import Decimal from "decimal.js";
import {
  currentMonthKey,
  monthKeysFrom,
  monthRange,
  parseMonthKey,
  shiftMonthKey,
} from "@/lib/dates";
import type { Currency } from "@/lib/money";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import type { Viewer } from "@/modules/identity/scope";
import {
  isProposalOpen,
  type RecommendationConfidence,
} from "@/modules/recommendations/domain";
import {
  listRecommendationDecisions,
  recordRecommendationOutcome,
} from "@/modules/recommendations/repository";
import type { CategoryKind } from "./domain";
import {
  aggregateBudgetTotals,
  BUDGET_RECOMMENDATION_KIND,
  buildBudgetRecommendations,
  evaluateBudgetOutcome,
  isBudgetRecommendationOutcome,
  parseBudgetOutcomeEvidence,
  parseBudgetRecommendationAction,
  parseBudgetRecommendationEvidence,
  RECOMMENDATION_FORMULA_VERSION,
  RECOMMENDATION_WINDOW_MONTHS,
  type BudgetOutcome,
  type RecommendationEvidence,
  type RecommendationSet,
} from "./recommendations";
import {
  listRecommendationBudgets,
  listRecommendationHistory,
  listRecommendationRecurring,
} from "./repository";

/** One accepted recommendation, with the outcome measured once its month is closed. */
export type AcceptedBudgetRecommendation = {
  id: string;
  categoryId: string;
  categoryName: string;
  categoryKind: CategoryKind;
  confidence: RecommendationConfidence;
  currency: Currency;
  targetYear: number;
  targetMonth: number;
  /** Exact decimal string of the envelope acceptance wrote. */
  appliedAmount: string;
  evidence: RecommendationEvidence;
  decidedAt: Date;
  outcome: BudgetOutcome | null;
  outcomeRecordedAt: Date | null;
};

export type BudgetRecommendationView = RecommendationSet & {
  accepted: AcceptedBudgetRecommendation[];
};

/**
 * Reads and builds the recommendations shown for one target month (M17-01).
 *
 * The window is the six complete months before the target month; the target month's
 * shared envelopes are what an acceptance could update. A decision still in force
 * (accepted, dismissed, or snoozed until a future deadline) hides the proposal; an
 * undone decision or an expired snooze re-opens it. `null` with `truncated` means the
 * history exceeded the read bound: the section says so instead of computing on a
 * partial history.
 *
 * Accepted recommendations are returned alongside so the owner can undo one and see
 * its outcome. Once the target month is closed, shared totals of its category/currency
 * are compared with the accepted envelope and the outcome is recorded once (idempotent
 * write); a truncated month read leaves the outcome unrecorded rather than guessed.
 */
export async function readBudgetRecommendations(
  viewer: Viewer,
  monthKey: string,
  now: Date = new Date(),
): Promise<{ set: BudgetRecommendationView | null; truncated: boolean }> {
  const target = parseMonthKey(monthKey);
  const windowKeys = monthKeysFrom(
    shiftMonthKey(monthKey, -RECOMMENDATION_WINDOW_MONTHS),
    RECOMMENDATION_WINDOW_MONTHS,
  );
  const first = parseMonthKey(windowKeys[0]);
  const last = parseMonthKey(windowKeys[windowKeys.length - 1]);
  const from = monthRange(first.year, first.month).start;
  const to = monthRange(last.year, last.month).end;

  const [history, budgets, recurring, decisions] = await Promise.all([
    listRecommendationHistory(viewer, { from, to }),
    listRecommendationBudgets(viewer, { year: target.year, month: target.month }),
    listRecommendationRecurring(viewer, { year: target.year, month: target.month }),
    listRecommendationDecisions(viewer, {
      kind: BUDGET_RECOMMENDATION_KIND,
      periodKey: monthKey,
      formulaVersion: RECOMMENDATION_FORMULA_VERSION,
    }),
  ]);

  if (history.truncated) {
    return { set: null, truncated: true };
  }

  const hiddenKeys = new Set(
    decisions
      .filter((decision) => !isProposalOpen(decision, now))
      .map((decision) => decision.subjectKey),
  );

  const generated = buildBudgetRecommendations({
    target: { year: target.year, month: target.month },
    transactions: history.rows,
    budgets,
    recurring,
    decidedKeys: hiddenKeys,
  });

  const acceptedRows = decisions.filter((decision) => decision.status === "ACCEPTED");
  const needsOutcome = acceptedRows.some((decision) => decision.outcomeRecordedAt === null);
  let monthTotals: Map<string, Decimal> | null = null;
  if (needsOutcome && monthKey < currentMonthKey(now)) {
    const range = monthRange(target.year, target.month);
    const monthHistory = await listRecommendationHistory(viewer, {
      from: range.start,
      to: range.end,
    });
    if (!monthHistory.truncated) {
      monthTotals = aggregateBudgetTotals(monthHistory.rows);
    }
  }

  const accepted: AcceptedBudgetRecommendation[] = [];
  for (const decision of acceptedRows) {
    const action = parseBudgetRecommendationAction(decision.proposedAction);
    const evidence = parseBudgetRecommendationEvidence(decision.evidence);
    if (!action || !evidence) {
      continue;
    }

    let outcome: BudgetOutcome | null = null;
    if (
      decision.outcomeRecordedAt !== null &&
      isBudgetRecommendationOutcome(decision.outcomeCode)
    ) {
      const storedEvidence = parseBudgetOutcomeEvidence(decision.outcomeEvidence);
      if (storedEvidence) {
        outcome = { code: decision.outcomeCode, evidence: storedEvidence };
      }
    } else if (monthTotals !== null) {
      const computed = evaluateBudgetOutcome({
        categoryKind: action.categoryKind,
        total: monthTotals.get(decision.subjectKey) ?? new Decimal(0),
        envelope: new Decimal(action.amount),
      });
      const recorded = await recordRecommendationOutcome(viewer, decision.id, {
        code: computed.code,
        evidence: computed.evidence,
      });
      if (recorded) {
        await recordAuditEventSafely({
          workspaceId: viewer.workspaceId,
          actorId: null,
          action: "recommendation.outcome",
          entityType: "RECOMMENDATION",
          entityId: decision.id,
          outcome: "SUCCESS",
          metadata: { kind: BUDGET_RECOMMENDATION_KIND, result: computed.code },
        });
      }
      outcome = computed;
    }

    accepted.push({
      id: decision.id,
      categoryId: action.categoryId,
      categoryName: action.categoryName,
      categoryKind: action.categoryKind,
      confidence: decision.confidence,
      currency: action.currency,
      targetYear: action.year,
      targetMonth: action.month,
      appliedAmount: action.amount,
      evidence,
      decidedAt: decision.decidedAt,
      outcome,
      outcomeRecordedAt: decision.outcomeRecordedAt,
    });
  }

  return {
    set: { ...generated, accepted },
    truncated: false,
  };
}
