import type { SessionUser } from "@/lib/auth/guard";
import { currentMonthKey } from "@/lib/dates";
import type { Currency } from "@/lib/money";
import { hasModule } from "@/modules/catalog/catalog";
import { viewerOf } from "@/modules/identity/scope";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import { isProposalOpen } from "@/modules/recommendations/domain";
import {
  listAcceptedRecommendations,
  listRecommendationDecisions,
} from "@/modules/recommendations/repository";
import {
  ProfitabilityInputTooLargeError,
  readProfitabilityInputs,
} from "@/modules/profitability/repository";
import type { ProfitabilityInputs } from "@/modules/profitability/rules";
import {
  buildCommercialInterventions,
  COMMERCIAL_INTERVENTION_FORMULA_VERSION,
  COMMERCIAL_INTERVENTION_KIND,
  interventionWindowRange,
  parseInterventionAction,
  parseInterventionEvidence,
  type InterventionEvidence,
  type InterventionRecommendation,
  type InterventionType,
  type InterventionWindow,
} from "./interventions";
import {
  listInterventionDrafts,
  listInterventionPullRequests,
  listInterventionReworkSignals,
  type InterventionDraftRecord,
} from "./interventions.repository";
import { listProjectMappings } from "./mapping.repository";
import {
  listBillingRates,
  listClients,
  listInternalCostRates,
  listProjects,
  listRevenueDocumentsBounded,
} from "./repository";
import { canReadInternalRates } from "./rates";

/** Upper bound on the revenue-document read (a cut disables billing/scope rules). */
export const MAX_INTERVENTION_REVENUE_DOCUMENTS = 5_000;

export class CommercialInterventionForbiddenError extends Error {
  constructor() {
    super("Commercial interventions require the read-internal-rates permission.");
    this.name = "CommercialInterventionForbiddenError";
  }
}

export type AcceptedCommercialIntervention = {
  id: string;
  intervention: InterventionType;
  confidence: RecommendationConfidence;
  currency: Currency | null;
  evidence: InterventionEvidence;
  decidedAt: Date;
  draft: InterventionDraftRecord | null;
};

export type InterventionUnavailable = {
  scope: boolean;
  billing: boolean;
  changeRequest: boolean;
  delivery: boolean;
  agentsDisabled: boolean;
};

export type CommercialInterventionView = {
  recommendations: InterventionRecommendation[];
  accepted: AcceptedCommercialIntervention[];
  window: InterventionWindow;
  unavailable: InterventionUnavailable;
};

/**
 * Reads commercial intervention suggestions and accepted drafts (M17-05).
 *
 * Requires `read-internal-rates` (margin/rate evidence is confidential). The four
 * windowed rules read bounded workspace-scoped data; a truncated or oversized source
 * disables the rules that depend on it instead of emitting on partial data, and the
 * page flags which rules are unavailable. Decisions in force for the current month
 * hide their proposal; accepted suggestions stay listed with their draft.
 */
export async function readCommercialInterventions(
  user: SessionUser,
  now: Date = new Date(),
): Promise<CommercialInterventionView> {
  if (!canReadInternalRates(user.workspace.role)) {
    throw new CommercialInterventionForbiddenError();
  }

  const viewer = viewerOf(user);
  const workspaceId = user.workspace.id;
  const periodKey = currentMonthKey(now);
  const { fromDay, asOfDay, endExclusive, window } = interventionWindowRange(now);
  const includeAgents = hasModule(user.workspace, "agents");

  const [
    projects,
    clients,
    billingRates,
    internalRates,
    mappings,
    revenue,
    pullRequests,
    reworkSignals,
    decisions,
    acceptedRows,
  ] = await Promise.all([
    listProjects(workspaceId),
    listClients(workspaceId),
    listBillingRates(workspaceId),
    listInternalCostRates(workspaceId),
    listProjectMappings(workspaceId),
    listRevenueDocumentsBounded(workspaceId, MAX_INTERVENTION_REVENUE_DOCUMENTS),
    listInterventionPullRequests(workspaceId, {
      from: fromDay,
      toExclusive: endExclusive,
    }),
    includeAgents
      ? listInterventionReworkSignals(workspaceId, {
          from: fromDay,
          toExclusive: endExclusive,
        })
      : Promise.resolve({ signals: [], truncated: false }),
    listRecommendationDecisions(viewer, {
      kind: COMMERCIAL_INTERVENTION_KIND,
      periodKey,
      formulaVersion: COMMERCIAL_INTERVENTION_FORMULA_VERSION,
    }),
    listAcceptedRecommendations(viewer, COMMERCIAL_INTERVENTION_KIND),
  ]);

  let profitabilityInputs: ProfitabilityInputs | null = null;
  let profitabilityUnavailable = false;
  try {
    profitabilityInputs = await readProfitabilityInputs(workspaceId, {
      from: fromDay,
      to: asOfDay,
    });
  } catch (error) {
    if (error instanceof ProfitabilityInputTooLargeError) {
      profitabilityUnavailable = true;
    } else {
      throw error;
    }
  }

  const hiddenKeys = new Set(
    decisions
      .filter((decision) => !isProposalOpen(decision, now))
      .map((decision) => decision.subjectKey),
  );

  const built = buildCommercialInterventions({
    asOf: now,
    periodKey,
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      clientId: project.clientId,
      clientName: project.clientName,
      billingModel: project.billingModel,
      currency: project.currency,
      archived: project.archived,
    })),
    clients: clients.map((client) => ({
      id: client.id,
      name: client.name,
      archived: client.archived,
    })),
    mappings,
    billingRates,
    internalRates,
    revenueDocuments: revenue.truncated ? [] : revenue.documents,
    profitabilityInputs: revenue.truncated ? null : profitabilityInputs,
    pullRequests: pullRequests.truncated ? [] : pullRequests.pullRequests,
    reworkSignals: reworkSignals.truncated ? [] : reworkSignals.signals,
    includeAgents,
    decidedKeys: hiddenKeys,
  });

  const drafts =
    acceptedRows.length > 0
      ? await listInterventionDrafts(
          viewer,
          acceptedRows.map((row) => row.id),
        )
      : [];
  const draftByRecommendation = new Map(
    drafts.map((draft) => [draft.recommendationId, draft]),
  );

  const accepted: AcceptedCommercialIntervention[] = [];
  for (const row of acceptedRows) {
    const action = parseInterventionAction(row.proposedAction);
    const evidence = parseInterventionEvidence(row.evidence);
    if (!action || !evidence) {
      continue;
    }
    accepted.push({
      id: row.id,
      intervention: action.intervention,
      confidence: row.confidence,
      currency: action.currency,
      evidence,
      decidedAt: row.decidedAt,
      draft: draftByRecommendation.get(row.id) ?? null,
    });
  }

  return {
    recommendations: built.recommendations,
    accepted,
    window,
    unavailable: {
      scope: profitabilityUnavailable || revenue.truncated,
      billing: revenue.truncated,
      changeRequest: pullRequests.truncated,
      delivery: includeAgents && reworkSignals.truncated,
      agentsDisabled: !includeAgents,
    },
  };
}
