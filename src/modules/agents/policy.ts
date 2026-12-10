import Decimal from "decimal.js";
import { aiBudgetInputSchema } from "@/modules/ai-costs/budgets";
import { looksLikeSecret } from "@/modules/ai-costs/source";
import type { Currency } from "@/lib/money";
import { InvalidAgentConfigError, validateModelRef, type ModelRef } from "./config";

/**
 * Agent policy validation (M13-06). Pure, no I/O.
 *
 * A policy is declarative: the platform never runs an agent and no gateway enforces
 * the allowed models. It records the guardrail, the optional per-agent alert
 * thresholds and, separately, the ceiling stored as an `AiBudget` row.
 *
 * Thresholds are percentages of the ceiling, 0–1000, two decimals at most. `null`
 * means "use the workspace AlertRule"; it is not a zero threshold.
 *
 * An override is an exception with a mandatory actor and reason. It never silences an
 * alert: it only records that someone allowed the situation, for the audit trail and
 * a future gateway.
 */

export const AGENT_POLICY_OVERRIDE_KINDS = ["CEILING", "MODEL"] as const;
export type AgentPolicyOverrideKind = (typeof AGENT_POLICY_OVERRIDE_KINDS)[number];

export const AGENT_POLICY_OVERRIDE_KIND_LABELS: Record<AgentPolicyOverrideKind, string> = {
  CEILING: "Plafond de dépense",
  MODEL: "Modèles autorisés",
};

export const MAX_ALLOWED_MODELS = 50;
export const MAX_OVERRIDE_REASON_LENGTH = 500;
export const MAX_POLICY_PERCENT = 1000;

const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;

export class InvalidAgentPolicyError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`Invalid agent policy ${field}: ${reason}`);
    this.name = "InvalidAgentPolicyError";
  }
}

export type AgentPolicyInput = {
  allowedModels?: unknown;
  thresholdPercent?: unknown;
  overrunMarginPercent?: unknown;
};

export type AgentPolicyValues = {
  allowedModels: ModelRef[];
  thresholdPercent: Decimal | null;
  overrunMarginPercent: Decimal | null;
};

export type AgentPolicyOverrideInput = {
  kind: unknown;
  reason: unknown;
  periodStart?: unknown;
  periodEnd?: unknown;
};

export type AgentPolicyOverrideValues = {
  kind: AgentPolicyOverrideKind;
  reason: string;
  periodStart: Date | null;
  periodEnd: Date | null;
};

/** `null` keeps the workspace rule; a number or numeric string is an explicit value. */
function percent(value: unknown, field: string): Decimal | null {
  if (value === undefined || value === null || value === "") return null;

  let parsed: Decimal;
  try {
    const text = typeof value === "string" ? value.trim().replace(/\s/g, "").replace(",", ".") : value;
    parsed = new Decimal(text as Decimal.Value);
  } catch {
    throw new InvalidAgentPolicyError(field, "expected a number");
  }

  if (!parsed.isFinite() || parsed.lessThan(0) || parsed.greaterThan(MAX_POLICY_PERCENT)) {
    throw new InvalidAgentPolicyError(field, `expected a percentage between 0 and ${MAX_POLICY_PERCENT}`);
  }
  if (parsed.decimalPlaces() > 2) {
    throw new InvalidAgentPolicyError(field, "at most two decimals");
  }

  return parsed;
}

function allowedModels(value: unknown): ModelRef[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new InvalidAgentPolicyError("allowedModels", "expected a list");
  if (value.length > MAX_ALLOWED_MODELS) {
    throw new InvalidAgentPolicyError("allowedModels", `at most ${MAX_ALLOWED_MODELS} models`);
  }

  const unique = new Map<string, ModelRef>();
  value.forEach((item, index) => {
    try {
      const ref = validateModelRef(item, `allowedModels[${index}]`);
      unique.set(`${ref.provider}/${ref.model}`, ref);
    } catch (error) {
      if (error instanceof InvalidAgentConfigError) {
        throw new InvalidAgentPolicyError(error.field, "invalid model reference");
      }
      throw error;
    }
  });

  return [...unique.values()].sort(
    (left, right) => left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model),
  );
}

/** Validates and normalises a policy into its storable form. */
export function validateAgentPolicy(input: AgentPolicyInput): AgentPolicyValues {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InvalidAgentPolicyError("policy", "expected an object");
  }

  return {
    allowedModels: allowedModels(input.allowedModels),
    thresholdPercent: percent(input.thresholdPercent, "thresholdPercent"),
    overrunMarginPercent: percent(input.overrunMarginPercent, "overrunMarginPercent"),
  };
}

function day(value: unknown, field: string): Date | null {
  if (value === undefined || value === null) return null;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidAgentPolicyError(field, "expected a date");
  }
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

/** Validates one recorded exception. */
export function validateAgentPolicyOverride(input: AgentPolicyOverrideInput): AgentPolicyOverrideValues {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InvalidAgentPolicyError("override", "expected an object");
  }

  const kind = input.kind;
  if (typeof kind !== "string" || !(AGENT_POLICY_OVERRIDE_KINDS as readonly string[]).includes(kind)) {
    throw new InvalidAgentPolicyError("kind", `expected one of ${AGENT_POLICY_OVERRIDE_KINDS.join(", ")}`);
  }

  if (typeof input.reason !== "string") throw new InvalidAgentPolicyError("reason", "expected text");
  const reason = input.reason.trim();
  if (reason === "") throw new InvalidAgentPolicyError("reason", "is required");
  if (reason.length > MAX_OVERRIDE_REASON_LENGTH) {
    throw new InvalidAgentPolicyError("reason", `at most ${MAX_OVERRIDE_REASON_LENGTH} characters`);
  }
  if (CONTROL_CHARACTERS.test(reason)) throw new InvalidAgentPolicyError("reason", "contains control characters");
  if (looksLikeSecret(reason)) throw new InvalidAgentPolicyError("reason", "looks like a credential");

  const periodStart = day(input.periodStart, "periodStart");
  const periodEnd = day(input.periodEnd, "periodEnd");
  if ((periodStart === null) !== (periodEnd === null)) {
    throw new InvalidAgentPolicyError("period", "expected both dates or neither");
  }
  if (periodStart && periodEnd && periodEnd < periodStart) {
    throw new InvalidAgentPolicyError("periodEnd", "is before periodStart");
  }

  return { kind: kind as AgentPolicyOverrideKind, reason, periodStart, periodEnd };
}

export type AgentCeilingValues = { amount: Decimal; currency: Currency };

/** Reuses the AI budget amount and currency rules with the agent dimension. */
export function validateAgentCeiling(
  agentId: string,
  input: { amount: unknown; currency: unknown },
): AgentCeilingValues {
  const parsed = aiBudgetInputSchema.safeParse({
    dimension: "agent",
    dimensionValue: agentId,
    amount: String(input.amount ?? ""),
    currency: String(input.currency ?? ""),
  });
  if (!parsed.success) {
    throw new InvalidAgentPolicyError(
      "ceiling",
      parsed.error.issues[0]?.message ?? "expected a positive amount and a supported currency",
    );
  }

  return { amount: parsed.data.amount, currency: parsed.data.currency };
}
