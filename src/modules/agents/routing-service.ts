import { currentMonthKey } from "@/lib/dates";
import type { Currency } from "@/lib/money";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import type { Viewer } from "@/modules/identity/scope";
import {
  isProposalOpen,
  type RecommendationConfidence,
} from "@/modules/recommendations/domain";
import {
  listAcceptedRecommendations,
  listRecommendationDecisions,
  recordRecommendationOutcome,
} from "@/modules/recommendations/repository";
import type { AgentTaskType } from "./taxonomy";
import {
  buildModelRoutingRecommendations,
  evaluateRoutingOutcome,
  isRoutingOutcome,
  MODEL_ROUTING_FORMULA_VERSION,
  MODEL_ROUTING_KIND,
  parseModelRoutingAction,
  parseModelRoutingEvidence,
  parseRoutingOutcomeEvidence,
  type ModelIdentity,
  type ModelRoutingEvidence,
  type ModelRoutingRecommendation,
  type RoutingOutcome,
} from "./routing";
import { listRoutingRuns } from "./repository";

/** One accepted routing recommendation, with its observed outcome when measurable. */
export type AcceptedModelRoutingRecommendation = {
  id: string;
  taskType: AgentTaskType;
  currency: Currency;
  from: ModelIdentity;
  to: ModelIdentity;
  confidence: RecommendationConfidence;
  evidence: ModelRoutingEvidence;
  decidedAt: Date;
  outcome: RoutingOutcome | null;
  outcomeRecordedAt: Date | null;
};

export type ModelRoutingView = {
  recommendations: ModelRoutingRecommendation[];
  accepted: AcceptedModelRoutingRecommendation[];
  insufficientModels: number;
  /** `YYYY-MM`, identity period of the open proposals. */
  periodKey: string;
};

/**
 * Reads model-routing recommendations (M17-03).
 *
 * Open proposals compare equivalent task classes across models over the bounded run
 * history; decisions recorded for the current month hide what is still in force
 * (accepted, dismissed or actively snoozed). Accepted recommendations from any month
 * stay listed with their outcome: once enough runs of the proposed model are ingested
 * after acceptance, the observation is recorded once and audited. A truncated run
 * history computes nothing rather than guessing.
 */
export async function readModelRoutingRecommendations(
  viewer: Viewer,
  now: Date = new Date(),
): Promise<{ set: ModelRoutingView | null; truncated: boolean }> {
  const periodKey = currentMonthKey(now);
  const [history, decisions, acceptedDecisions] = await Promise.all([
    listRoutingRuns(viewer.workspaceId),
    listRecommendationDecisions(viewer, {
      kind: MODEL_ROUTING_KIND,
      periodKey,
      formulaVersion: MODEL_ROUTING_FORMULA_VERSION,
    }),
    listAcceptedRecommendations(viewer, MODEL_ROUTING_KIND),
  ]);

  if (history.truncated) {
    return { set: null, truncated: true };
  }

  const hiddenKeys = new Set(
    decisions
      .filter((decision) => !isProposalOpen(decision, now))
      .map((decision) => decision.subjectKey),
  );
  const generated = buildModelRoutingRecommendations({
    periodKey,
    runs: history.runs,
    decidedKeys: hiddenKeys,
  });

  const accepted: AcceptedModelRoutingRecommendation[] = [];
  for (const decision of acceptedDecisions) {
    const action = parseModelRoutingAction(decision.proposedAction);
    const evidence = parseModelRoutingEvidence(decision.evidence);
    if (!action || !evidence) {
      continue;
    }

    let outcome: RoutingOutcome | null = null;
    if (
      decision.outcomeRecordedAt !== null &&
      isRoutingOutcome(decision.outcomeCode)
    ) {
      const stored = parseRoutingOutcomeEvidence(decision.outcomeEvidence);
      if (stored) {
        outcome = { code: decision.outcomeCode, evidence: stored };
      }
    } else {
      const computed = evaluateRoutingOutcome({
        baseline: evidence,
        runs: history.runs,
        decidedAt: decision.decidedAt,
      });
      if (computed) {
        const recorded = await recordRecommendationOutcome(viewer, decision.id, {
          code: computed.code,
          evidence: computed.evidence as unknown as Record<string, unknown>,
        });
        if (recorded) {
          await recordAuditEventSafely({
            workspaceId: viewer.workspaceId,
            actorId: null,
            action: "recommendation.outcome",
            entityType: "RECOMMENDATION",
            entityId: decision.id,
            outcome: "SUCCESS",
            metadata: { kind: MODEL_ROUTING_KIND, result: computed.code },
          });
        }
        outcome = computed;
      }
    }

    accepted.push({
      id: decision.id,
      taskType: action.taskType,
      currency: action.currency,
      from: action.from,
      to: action.to,
      confidence: decision.confidence,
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
      insufficientModels: generated.insufficientModels,
      periodKey,
    },
    truncated: false,
  };
}
