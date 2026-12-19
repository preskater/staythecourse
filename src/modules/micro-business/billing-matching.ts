import { billingBehaviour, type BillingModel } from "./domain";

/**
 * Invoice-to-project matching (M16-03): pure rules, no I/O.
 *
 * Two levels, deliberate and documented:
 *
 * 1. **Exact metadata.** An imported invoice or credit note whose provider metadata has
 *    the key `project_ref` (non-empty string, trimmed) and whose value equals a project's
 *    `billingReference` exactly (case-sensitive) belongs to that project. The reference
 *    is unique per workspace, so there is at most one project. Archived projects are
 *    eligible: the reference was written explicitly on the document. A credit note whose
 *    own metadata does not match follows its parent invoice when that invoice is
 *    assigned (exact structural relation).
 *
 * 2. **Suggestions** for everything else. A suggestion is deterministic and never
 *    auto-assigned: a human confirms or dismisses it. Only archived-excluded, billable
 *    projects with at least one strong signal are candidates:
 *    - the Stripe customer name equals the project's client name (normalised: NFKC,
 *      trimmed, whitespace collapsed, lowercase): +50;
 *    - the project name appears as a contiguous token phrase in an invoice line
 *      description: +30;
 *    - the invoice currency equals the project reference currency: +10;
 *    - the invoice issue day (UTC) is inside the project's start/end bounds (when set):
 *      +10.
 *    Scores are capped at 100; confidence is HIGH at 70+, MEDIUM at 40+, LOW otherwise.
 *    Candidates are ranked by score, then project name, then id.
 *
 * Dismissed candidates are excluded from future suggestions. Nothing in this module
 * reads or writes the database.
 */

export const BILLING_PROJECT_REFERENCE_KEY = "project_ref";

export const SUGGESTION_POINTS = {
  CLIENT_NAME_EXACT: 50,
  PROJECT_NAME_IN_LINES: 30,
  CURRENCY_MATCH: 10,
  PERIOD_MATCH: 10,
} as const;

export const CONFIDENCE_HIGH_MIN = 70;
export const CONFIDENCE_MEDIUM_MIN = 40;

export type SuggestionEvidenceCode = keyof typeof SUGGESTION_POINTS;
export type SuggestionConfidence = "HIGH" | "MEDIUM" | "LOW";

export const SUGGESTION_EVIDENCE_LABELS: Record<SuggestionEvidenceCode, string> = {
  CLIENT_NAME_EXACT: "Nom du client Stripe identique au client du projet",
  PROJECT_NAME_IN_LINES: "Nom du projet cité dans une ligne de facture",
  CURRENCY_MATCH: "Même devise que le projet",
  PERIOD_MATCH: "Date d'émission dans les dates du projet",
};

export const CONFIDENCE_LABELS: Record<SuggestionConfidence, string> = {
  HIGH: "Élevée",
  MEDIUM: "Moyenne",
  LOW: "Faible",
};

export const BILLING_MATCH_DECISIONS = ["METADATA_MATCH", "PARENT_INVOICE", "CONFIRM", "DISMISS"] as const;
export type BillingMatchDecision = (typeof BILLING_MATCH_DECISIONS)[number];

export const BILLING_MATCH_DECISION_LABELS: Record<BillingMatchDecision, string> = {
  METADATA_MATCH: "Métadonnée project_ref",
  PARENT_INVOICE: "Facture parente",
  CONFIRM: "Suggestion confirmée",
  DISMISS: "Suggestion écartée",
};

/** The evidence stored with a human decision: codes and numbers, no free text. */
export function suggestionBasis(suggestion: ProjectSuggestion): Record<string, unknown> {
  return {
    kind: "suggestion",
    score: suggestion.score,
    confidence: suggestion.confidence,
    evidence: suggestion.evidence.map((item) => ({ code: item.code, points: item.points })),
  };
}

/** Human-readable summary of a decision basis; never a guess on malformed data. */
export function describeMatchBasis(basis: unknown): string {
  if (typeof basis !== "object" || basis === null || Array.isArray(basis)) return "";
  const record = basis as Record<string, unknown>;
  if (record.kind === "metadata" && typeof record.key === "string" && typeof record.value === "string") {
    return `${record.key} = ${record.value}`;
  }
  if (record.kind === "parent_invoice" && typeof record.parentExternalId === "string") {
    return `facture parente ${record.parentExternalId}`;
  }
  if (
    record.kind === "suggestion" &&
    typeof record.score === "number" &&
    typeof record.confidence === "string" &&
    Array.isArray(record.evidence)
  ) {
    const confidence =
      CONFIDENCE_LABELS[record.confidence as SuggestionConfidence] ?? record.confidence;
    const labels = record.evidence
      .map((item) => {
        if (typeof item !== "object" || item === null) return null;
        const code = (item as { code?: unknown }).code;
        return typeof code === "string"
          ? (SUGGESTION_EVIDENCE_LABELS[code as SuggestionEvidenceCode] ?? null)
          : null;
      })
      .filter((label): label is string => label !== null);
    return [`${confidence} (${record.score} pts)`, ...labels].join(" · ");
  }
  return "";
}

export type SuggestionEvidence = {
  code: SuggestionEvidenceCode;
  points: number;
};

export type ProjectSuggestion = {
  projectId: string;
  projectName: string;
  score: number;
  confidence: SuggestionConfidence;
  evidence: SuggestionEvidence[];
};

export type MatchingProject = {
  id: string;
  name: string;
  billingModel: BillingModel;
  currency: string;
  clientName: string | null;
  startDate: Date | null;
  endDate: Date | null;
  archived: boolean;
};

export type MatchingInvoice = {
  currency: string;
  issuedAt: Date | null;
  lineDescriptions: readonly (string | null)[];
};

export type ReferenceProject = {
  id: string;
  billingReference: string | null;
};

export type MetadataMatch = {
  key: typeof BILLING_PROJECT_REFERENCE_KEY;
  value: string;
  projectId: string;
};

/** The trimmed `project_ref` metadata value, or `null` when absent/blank. */
export function metadataProjectReference(metadata: unknown): string | null {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>)[BILLING_PROJECT_REFERENCE_KEY];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Exact metadata match: one project whose reference equals the `project_ref` value.
 * Zero or several matches (several only possible if the caller ignores the unique
 * constraint) produce no match — never a guess.
 */
export function matchProjectByMetadata(
  metadata: unknown,
  projects: readonly ReferenceProject[],
): MetadataMatch | null {
  const reference = metadataProjectReference(metadata);
  if (reference === null) return null;
  const matches = projects.filter(
    (project) => project.billingReference !== null && project.billingReference.trim() === reference,
  );
  if (matches.length !== 1) return null;
  return { key: BILLING_PROJECT_REFERENCE_KEY, value: reference, projectId: matches[0].id };
}

export function normalizeMatchText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("fr");
}

function tokens(value: string): string[] {
  return normalizeMatchText(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

function containsPhrase(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function utcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function periodContains(project: MatchingProject, issuedDay: number): boolean {
  if (project.startDate === null && project.endDate === null) return false;
  if (project.startDate !== null && issuedDay < utcDay(project.startDate)) return false;
  if (project.endDate !== null && issuedDay > utcDay(project.endDate)) return false;
  return true;
}

function confidenceOf(score: number): SuggestionConfidence {
  if (score >= CONFIDENCE_HIGH_MIN) return "HIGH";
  if (score >= CONFIDENCE_MEDIUM_MIN) return "MEDIUM";
  return "LOW";
}

/**
 * Deterministic suggestions for one invoice, ranked. Archived and non-billable projects
 * and candidates already dismissed are never returned.
 */
export function suggestProjects(input: {
  invoice: MatchingInvoice;
  /** Billing customer display name (`BillingCustomer.name`), or `null` when unknown. */
  customerName: string | null;
  projects: readonly MatchingProject[];
  dismissedProjectIds?: ReadonlySet<string>;
}): ProjectSuggestion[] {
  const customer = input.customerName === null ? "" : normalizeMatchText(input.customerName);
  const lineTokens = input.invoice.lineDescriptions
    .filter((description): description is string => typeof description === "string" && description.trim() !== "")
    .map((description) => tokens(description));
  const currency = input.invoice.currency.toUpperCase();
  const issuedDay = input.invoice.issuedAt === null ? null : utcDay(input.invoice.issuedAt);
  const suggestions: ProjectSuggestion[] = [];

  for (const project of input.projects) {
    if (project.archived || !billingBehaviour(project.billingModel).billable) continue;
    if (input.dismissedProjectIds?.has(project.id)) continue;

    const evidence: SuggestionEvidence[] = [];
    const clientMatched =
      customer !== "" &&
      project.clientName !== null &&
      normalizeMatchText(project.clientName) === customer;
    if (clientMatched) {
      evidence.push({ code: "CLIENT_NAME_EXACT", points: SUGGESTION_POINTS.CLIENT_NAME_EXACT });
    }

    const nameTokens = tokens(project.name);
    const nameCited = nameTokens.length > 0 && lineTokens.some((line) => containsPhrase(line, nameTokens));
    if (nameCited) {
      evidence.push({ code: "PROJECT_NAME_IN_LINES", points: SUGGESTION_POINTS.PROJECT_NAME_IN_LINES });
    }

    // At least one strong signal (client or project name) is required: currency alone
    // would suggest every project of the same currency.
    if (!clientMatched && !nameCited) continue;

    if (project.currency.toUpperCase() === currency) {
      evidence.push({ code: "CURRENCY_MATCH", points: SUGGESTION_POINTS.CURRENCY_MATCH });
    }
    if (issuedDay !== null && periodContains(project, issuedDay)) {
      evidence.push({ code: "PERIOD_MATCH", points: SUGGESTION_POINTS.PERIOD_MATCH });
    }

    const score = Math.min(
      100,
      evidence.reduce((total, item) => total + item.points, 0),
    );
    suggestions.push({
      projectId: project.id,
      projectName: project.name,
      score,
      confidence: confidenceOf(score),
      evidence,
    });
  }

  return suggestions.sort(
    (left, right) =>
      right.score - left.score ||
      left.projectName.localeCompare(right.projectName, "fr") ||
      left.projectId.localeCompare(right.projectId),
  );
}
