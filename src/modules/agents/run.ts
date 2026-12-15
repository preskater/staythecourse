import { looksLikeSecret } from "@/modules/ai-costs/source";
import {
  CONNECTION_CONSENT_KINDS,
  InvalidCapturedContentError,
  validateCapturedContent,
  type CapturedContent,
  type ConnectionConsentKind,
} from "@/modules/privacy/domain";
import { validateOutcome, validateTaskType, type AgentRunOutcome, type AgentTaskType } from "./taxonomy";

/**
 * Agent run contract (M13-02, content opt-in M18-03). Pure, no I/O.
 *
 * Metadata only by default. `prompt` and `completion` are recognised by the contract
 * but the repository refuses them unless the workspace content consent is active;
 * naming `sourceConnectionKind`/`sourceConnectionId` also requires that connection's
 * consent. Any other field is refused as unknown.
 *
 * Unknown is not zero: an absent or `null` field stays unknown. On re-ingestion it
 * leaves the stored value untouched, so a later, thinner report never erases data.
 */

export const AGENT_RUN_RESULTS = ["SUCCEEDED", "FAILED", "CANCELLED"] as const;
export type AgentRunResult = (typeof AGENT_RUN_RESULTS)[number];

/** Downstream quality signals (M13-04); URL-only and never a causality claim. */
export const AGENT_RUN_SIGNAL_KINDS = ["REVERT", "DEFECT", "ROLLBACK"] as const;
export type AgentRunSignalKind = (typeof AGENT_RUN_SIGNAL_KINDS)[number];

export type AgentRunSignal = {
  readonly kind: AgentRunSignalKind;
  readonly url: string;
};

/** Fields a complete run reports; any of them unknown makes the run partial. */
export const RUN_TRACKED_FIELDS = [
  "traceId",
  "startedAt",
  "endedAt",
  "inputTokens",
  "outputTokens",
  "retries",
  "toolCalls",
  "result",
  "initiator",
] as const;
export type RunTrackedField = (typeof RUN_TRACKED_FIELDS)[number];

export const MAX_RUNS_PER_INGESTION = 500;
export const MAX_DELIVERY_LINKS = 20;
export const MAX_COST_LINKS = 100;
export const MAX_RUN_SIGNALS = 20;
const MAX_REFERENCE_LENGTH = 200;
const MAX_URL_LENGTH = 2048;
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const ALLOWED_KEYS = new Set<string>([
  "externalRef",
  "agentVersionId",
  "deliveryLinks",
  "costEntryIds",
  "taskType",
  "outcome",
  "signals",
  "prompt",
  "completion",
  "sourceConnectionKind",
  "sourceConnectionId",
  ...RUN_TRACKED_FIELDS,
]);

export class InvalidAgentRunError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`Invalid agent run ${field}: ${reason}`);
    this.name = "InvalidAgentRunError";
  }
}

export type AgentRunInput = Record<string, unknown>;

/** `undefined` means unknown: not written on create, not overwritten on update. */
export type AgentRunWrite = {
  readonly externalRef: string;
  readonly agentVersionId: string;
  readonly traceId?: string;
  readonly startedAt?: Date;
  readonly endedAt?: Date;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly retries?: number;
  readonly toolCalls?: number;
  readonly result?: AgentRunResult;
  readonly initiator?: string;
  /** Taxonomy (M13-03), set by the adapter; `UNKNOWN` is an explicit value. */
  readonly taskType?: AgentTaskType;
  readonly outcome?: AgentRunOutcome;
  /** Added to the stored links, never replacing them. */
  readonly deliveryLinks: readonly string[];
  /** Added to the stored signals, never replacing them. */
  readonly signals: readonly AgentRunSignal[];
  /** Added to the stored cost links, never replacing them. */
  readonly costEntryIds: readonly string[];
  /** Present only when the payload carried prompt/completion content. */
  readonly content?: CapturedContent;
  /**
   * Optional source connection of the payload. When content is supplied with one, the
   * connection must belong to the workspace and have its own content consent enabled
   * (in addition to the workspace consent).
   */
  readonly sourceConnection?: { kind: ConnectionConsentKind; id: string };
};

function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

function reference(value: unknown, field: string): string {
  if (typeof value !== "string") throw new InvalidAgentRunError(field, "expected text");

  const trimmed = value.trim();
  if (trimmed === "") throw new InvalidAgentRunError(field, "is empty");
  if (trimmed.length > MAX_REFERENCE_LENGTH) {
    throw new InvalidAgentRunError(field, `at most ${MAX_REFERENCE_LENGTH} characters`);
  }
  if (CONTROL_CHARACTERS.test(trimmed)) throw new InvalidAgentRunError(field, "contains control characters");
  if (looksLikeSecret(trimmed)) throw new InvalidAgentRunError(field, "looks like a credential");

  return trimmed;
}

function instant(value: unknown, field: string): Date {
  const date =
    value instanceof Date ? value : typeof value === "string" && ISO_INSTANT.test(value) ? new Date(value) : null;

  if (!date || Number.isNaN(date.getTime())) {
    throw new InvalidAgentRunError(field, "expected an ISO 8601 instant with a time zone");
  }

  return date;
}

function count(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new InvalidAgentRunError(field, "expected a non-negative integer");
  }

  return value;
}

function deliveryLink(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) throw new InvalidAgentRunError(field, "expected a URL");

  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new InvalidAgentRunError(field, "expected a URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InvalidAgentRunError(field, "expected http(s)");
  if (url.username || url.password || looksLikeSecret(url.href)) {
    throw new InvalidAgentRunError(field, "must not carry credentials");
  }

  return url.href;
}

function list<T>(value: unknown, field: string, max: number, item: (value: unknown, index: number) => T): T[] {
  if (absent(value)) return [];
  if (!Array.isArray(value)) throw new InvalidAgentRunError(field, "expected a list");
  if (value.length > max) throw new InvalidAgentRunError(field, `at most ${max} items`);
  return [...new Set(value.map(item))];
}

const SIGNAL_KEYS = new Set(["kind", "url"]);

function signal(value: unknown, index: number): AgentRunSignal {
  const field = `signals[${index}]`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidAgentRunError(field, "expected an object");
  }

  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!SIGNAL_KEYS.has(key)) throw new InvalidAgentRunError(`${field}.${key}`, "is not part of the signal contract");
  }

  const kind = record.kind;
  if (typeof kind !== "string" || !(AGENT_RUN_SIGNAL_KINDS as readonly string[]).includes(kind)) {
    throw new InvalidAgentRunError(`${field}.kind`, `expected one of ${AGENT_RUN_SIGNAL_KINDS.join(", ")}`);
  }

  return { kind: kind as AgentRunSignalKind, url: deliveryLink(record.url, `${field}.url`) };
}

function signalList(value: unknown): AgentRunSignal[] {
  if (absent(value)) return [];
  if (!Array.isArray(value)) throw new InvalidAgentRunError("signals", "expected a list");
  if (value.length > MAX_RUN_SIGNALS) throw new InvalidAgentRunError("signals", `at most ${MAX_RUN_SIGNALS} items`);

  const seen = new Map<string, AgentRunSignal>();
  value.forEach((item, index) => {
    const parsed = signal(item, index);
    seen.set(`${parsed.kind}\n${parsed.url}`, parsed);
  });
  return [...seen.values()];
}

/** Validates one run report into its storable form. */
export function validateAgentRun(input: AgentRunInput): AgentRunWrite {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InvalidAgentRunError("run", "expected an object");
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) throw new InvalidAgentRunError(key, "is not part of the run metadata contract");
  }

  const optional = <T>(key: string, parse: (value: unknown, field: string) => T): T | undefined =>
    absent(input[key]) ? undefined : parse(input[key], key);

  const startedAt = optional("startedAt", instant);
  const endedAt = optional("endedAt", instant);
  if (startedAt && endedAt && endedAt < startedAt) {
    throw new InvalidAgentRunError("endedAt", "is before startedAt");
  }

  let content: CapturedContent | undefined;
  try {
    content = validateCapturedContent(input.prompt, input.completion);
  } catch (error) {
    if (error instanceof InvalidCapturedContentError) {
      throw new InvalidAgentRunError(error.field, error.reason);
    }
    throw error;
  }

  const sourceConnection = parseSourceConnection(
    input.sourceConnectionKind,
    input.sourceConnectionId,
  );

  return {
    externalRef: reference(input.externalRef, "externalRef"),
    agentVersionId: reference(input.agentVersionId, "agentVersionId"),
    traceId: optional("traceId", reference),
    startedAt,
    endedAt,
    inputTokens: optional("inputTokens", count),
    outputTokens: optional("outputTokens", count),
    retries: optional("retries", count),
    toolCalls: optional("toolCalls", count),
    result: optional("result", (value, field) => {
      if (typeof value !== "string" || !(AGENT_RUN_RESULTS as readonly string[]).includes(value)) {
        throw new InvalidAgentRunError(field, "unknown result");
      }
      return value as AgentRunResult;
    }),
    initiator: optional("initiator", reference),
    taskType: optional("taskType", validateTaskType),
    outcome: optional("outcome", validateOutcome),
    deliveryLinks: list(input.deliveryLinks, "deliveryLinks", MAX_DELIVERY_LINKS, (value, index) =>
      deliveryLink(value, `deliveryLinks[${index}]`),
    ),
    signals: signalList(input.signals),
    costEntryIds: list(input.costEntryIds, "costEntryIds", MAX_COST_LINKS, (value, index) =>
      reference(value, `costEntryIds[${index}]`),
    ),
    content,
    sourceConnection,
  };
}

function parseSourceConnection(
  kindValue: unknown,
  idValue: unknown,
): AgentRunWrite["sourceConnection"] {
  const kindAbsent = absent(kindValue);
  const idAbsent = absent(idValue);
  if (kindAbsent && idAbsent) return undefined;

  if (kindAbsent !== idAbsent) {
    throw new InvalidAgentRunError(
      kindAbsent ? "sourceConnectionKind" : "sourceConnectionId",
      "sourceConnectionKind and sourceConnectionId must be provided together",
    );
  }

  if (
    typeof kindValue !== "string" ||
    !(CONNECTION_CONSENT_KINDS as readonly string[]).includes(kindValue)
  ) {
    throw new InvalidAgentRunError(
      "sourceConnectionKind",
      `expected one of ${CONNECTION_CONSENT_KINDS.join(", ")}`,
    );
  }

  return {
    kind: kindValue as ConnectionConsentKind,
    id: reference(idValue, "sourceConnectionId"),
  };
}

/** Tracked fields still unknown on a stored run; empty means the run is complete. */
export function missingRunFields(run: Readonly<Record<RunTrackedField, unknown>>): RunTrackedField[] {
  return RUN_TRACKED_FIELDS.filter((field) => run[field] === null || run[field] === undefined);
}
