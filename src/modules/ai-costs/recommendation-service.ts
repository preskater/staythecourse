import Decimal from "decimal.js";
import {
  currentMonthKey,
  monthKeysFrom,
  monthRange,
  parseMonthKey,
  shiftMonthKey,
} from "@/lib/dates";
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
import {
  AI_RECOMMENDATION_FORMULA_VERSION,
  AI_RECOMMENDATION_KIND,
  AI_RECOMMENDATION_WINDOW_MONTHS,
  buildAiSpendRecommendations,
  evaluateAiSpendOutcome,
  isAiSpendOutcome,
  parseAiSpendAction,
  parseAiSpendEvidence,
  parseAiSpendOutcomeEvidence,
  type AiRecommendationScope,
  type AiSpendOutcome,
  type AiSpendRecommendation,
  type AiSpendRecommendationEvidence,
} from "./recommendations";
import {
  listAiBudgets,
  listAiRecommendationHistory,
  readAiScopeSpend,
} from "./repository";
import { listAiSubscriptions } from "./subscription.repository";

/** One accepted AI cap recommendation, with its outcome once measurable. */
export type AcceptedAiSpendRecommendation = {
  id: string;
  scope: AiRecommendationScope;
  confidence: RecommendationConfidence;
  targetYear: number;
  targetMonth: number;
  /** Exact decimal string of the cap acceptance wrote. */
  appliedAmount: string;
  evidence: AiSpendRecommendationEvidence;
  decidedAt: Date;
  outcome: AiSpendOutcome | null;
  outcomeRecordedAt: Date | null;
};

export type AiSpendRecommendationView = {
  recommendations: AiSpendRecommendation[];
  accepted: AcceptedAiSpendRecommendation[];
  insufficientScopes: number;
  window: { from: string; to: string };
};

/**
 * Reads AI spend threshold recommendations for one target month (M17-02).
 *
 * Proposals are computed from the 24 complete months before the target month, the
 * subscription register and the existing AI budgets; decisions still in force hide a
 * proposal, an undone decision or expired snooze re-opens it. Accepted recommendations
 * are listed alongside. Once the target month is closed and the scope has entries, the
 * actual spend is compared with the applied cap and the outcome is recorded once. A
 * truncated ledger read computes nothing rather than guessing.
 */
export async function readAiSpendRecommendations(
  viewer: Viewer,
  monthKey: string,
  now: Date = new Date(),
): Promise<{ set: AiSpendRecommendationView | null; truncated: boolean }> {
  const target = parseMonthKey(monthKey);
  const windowKeys = monthKeysFrom(
    shiftMonthKey(monthKey, -AI_RECOMMENDATION_WINDOW_MONTHS),
    AI_RECOMMENDATION_WINDOW_MONTHS,
  );
  const first = parseMonthKey(windowKeys[0]);
  const last = parseMonthKey(windowKeys[windowKeys.length - 1]);
  const from = monthRange(first.year, first.month).start;
  const to = monthRange(last.year, last.month).end;

  const [history, budgets, subscriptions, decisions] = await Promise.all([
    listAiRecommendationHistory(viewer.workspaceId, { from, to }),
    listAiBudgets(viewer.workspaceId),
    listAiSubscriptions(viewer.workspaceId),
    listRecommendationDecisions(viewer, {
      kind: AI_RECOMMENDATION_KIND,
      periodKey: monthKey,
      formulaVersion: AI_RECOMMENDATION_FORMULA_VERSION,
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
  const generated = buildAiSpendRecommendations({
    target: { year: target.year, month: target.month },
    history: history.rows,
    budgets,
    subscriptions,
    decidedKeys: hiddenKeys,
  });

  const acceptedRows = decisions.filter((decision) => decision.status === "ACCEPTED");
  const monthClosed = monthKey < currentMonthKey(now);
  const accepted: AcceptedAiSpendRecommendation[] = [];

  for (const decision of acceptedRows) {
    const action = parseAiSpendAction(decision.proposedAction);
    const evidence = parseAiSpendEvidence(decision.evidence);
    if (!action || !evidence) {
      continue;
    }
    const scope: AiRecommendationScope = {
      dimension: action.dimension,
      dimensionValue: action.dimensionValue,
      currency: action.currency,
    };

    let outcome: AiSpendOutcome | null = null;
    if (
      decision.outcomeRecordedAt !== null &&
      isAiSpendOutcome(decision.outcomeCode)
    ) {
      const stored = parseAiSpendOutcomeEvidence(decision.outcomeEvidence);
      if (stored) {
        outcome = { code: decision.outcomeCode, evidence: stored };
      }
    } else if (monthClosed) {
      const range = monthRange(target.year, target.month);
      const actual = await readAiScopeSpend(viewer.workspaceId, scope, {
        from: range.start,
        to: range.end,
      });
      // No entry in the closed month is missing data, not a spend of zero.
      if (actual.entryCount > 0) {
        const computed = evaluateAiSpendOutcome({
          scope,
          total: actual.total,
          cap: new Decimal(action.amount),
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
            metadata: { kind: AI_RECOMMENDATION_KIND, result: computed.code },
          });
        }
        outcome = computed;
      }
    }

    accepted.push({
      id: decision.id,
      scope,
      confidence: decision.confidence,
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
    set: {
      recommendations: generated.recommendations,
      accepted,
      insufficientScopes: generated.insufficientScopes,
      window: generated.window,
    },
    truncated: false,
  };
}
