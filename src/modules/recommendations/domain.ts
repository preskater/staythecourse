/**
 * Recommendation framework — shared contract (M17-01).
 *
 * A recommendation is an **explainable proposal**, never a silent financial mutation:
 * generators are deterministic and pure, computed on read from shared rows only, and
 * only an explicit user decision (accept, dismiss, snooze, undo) writes anything.
 *
 * Each recommendation is identified by `kind`, a kind-specific `subjectKey`, a
 * kind-specific `periodKey` and the `formulaVersion` of the generator. That identity is
 * unique per workspace, so a decision is idempotent, a snooze can expire and an undo
 * can re-open the same proposal; a formula change re-opens it under a new version.
 *
 * What is stored is what the decision was made on: `evidence` (aggregates documented by
 * the kind), `proposedAction` (the exact payload an acceptance applies), `confidence`
 * (kind-specific rule) and `previousState` (the snapshot undo restores). An accepted
 * recommendation also stores its `outcome` once, when the kind's evaluator can measure
 * it. The full sequence of decisions lives in the append-only audit trail.
 */

export const RECOMMENDATION_STATUSES = [
  "ACCEPTED",
  "DISMISSED",
  "SNOOZED",
  "UNDONE",
] as const;
export type RecommendationStatus = (typeof RECOMMENDATION_STATUSES)[number];

export const RECOMMENDATION_CONFIDENCES = ["LOW", "MEDIUM", "HIGH"] as const;
export type RecommendationConfidence = (typeof RECOMMENDATION_CONFIDENCES)[number];

/** Snooze lengths offered by the interface, in days. */
export const SNOOZE_DURATION_DAYS = [7, 30] as const;
export type SnoozeDays = (typeof SNOOZE_DURATION_DAYS)[number];

export function isSnoozeDays(value: unknown): value is SnoozeDays {
  return (
    typeof value === "number" &&
    (SNOOZE_DURATION_DAYS as readonly number[]).includes(value)
  );
}

/** A generated proposal before any decision exists. */
export type RecommendationProposal<
  TEvidence = Record<string, unknown>,
  TAction = Record<string, unknown>,
> = {
  kind: string;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: RecommendationConfidence;
  evidence: TEvidence;
  proposedAction: TAction;
};

/** One stored decision, as read back from `Recommendation`. */
export type RecommendationDecisionRecord = {
  id: string;
  userId: string | null;
  kind: string;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: RecommendationConfidence;
  evidence: unknown;
  proposedAction: unknown;
  previousState: unknown;
  status: RecommendationStatus;
  snoozedUntil: Date | null;
  decidedAt: Date;
  undoneAt: Date | null;
  outcomeCode: string | null;
  outcomeEvidence: unknown;
  outcomeRecordedAt: Date | null;
};

/** The outcome a kind's evaluator records once, after acceptance. */
export type RecommendationOutcome = {
  code: string;
  evidence: Record<string, unknown>;
};

/**
 * Whether the proposal is still open for a decision.
 *
 * No decision yet, or an undone one, is open. A snooze hides the proposal until its
 * deadline; an acceptance moves it to the accepted list instead; a dismissal silences
 * it for the period and formula version.
 */
export function isProposalOpen(
  decision: Pick<RecommendationDecisionRecord, "status" | "snoozedUntil"> | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!decision) {
    return true;
  }

  switch (decision.status) {
    case "UNDONE":
      return true;
    case "SNOOZED":
      return decision.snoozedUntil === null || decision.snoozedUntil.getTime() <= now.getTime();
    case "ACCEPTED":
    case "DISMISSED":
      return false;
  }
}

/** Undo is only available while the acceptance is the latest decision. */
export function canUndo(status: RecommendationStatus): boolean {
  return status === "ACCEPTED";
}

export function snoozeDeadline(now: Date, days: SnoozeDays): Date {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}
