import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth/guard";
import {
  COMMERCIAL_INTERVENTION_KIND,
  type InterventionRecommendation,
} from "./interventions";

/**
 * Commercial intervention service (M17-05): permission gate, truncated/oversized
 * source handling, decisions/drafts listing and agents-disabled behaviour.
 */
class ProfitabilityInputTooLargeError extends Error {}

const listProjectsMock = vi.fn();
const listClientsMock = vi.fn();
const listBillingRatesMock = vi.fn();
const listInternalCostRatesMock = vi.fn();
const listRevenueMock = vi.fn();
const listMappingsMock = vi.fn();
const profitabilityMock = vi.fn();
const listPullRequestsMock = vi.fn();
const listSignalsMock = vi.fn();
const listDraftsMock = vi.fn();
const decisionsMock = vi.fn();
const acceptedMock = vi.fn();

vi.mock("./repository", () => ({
  listProjects: (...args: unknown[]) => listProjectsMock(...args),
  listClients: (...args: unknown[]) => listClientsMock(...args),
  listBillingRates: (...args: unknown[]) => listBillingRatesMock(...args),
  listInternalCostRates: (...args: unknown[]) => listInternalCostRatesMock(...args),
  listRevenueDocumentsBounded: (...args: unknown[]) => listRevenueMock(...args),
}));
vi.mock("./mapping.repository", () => ({
  listProjectMappings: (...args: unknown[]) => listMappingsMock(...args),
}));
vi.mock("@/modules/profitability/repository", () => ({
  ProfitabilityInputTooLargeError,
  readProfitabilityInputs: (...args: unknown[]) => profitabilityMock(...args),
}));
vi.mock("./interventions.repository", () => ({
  listInterventionPullRequests: (...args: unknown[]) => listPullRequestsMock(...args),
  listInterventionReworkSignals: (...args: unknown[]) => listSignalsMock(...args),
  listInterventionDrafts: (...args: unknown[]) => listDraftsMock(...args),
}));
vi.mock("@/modules/recommendations/repository", () => ({
  listRecommendationDecisions: (...args: unknown[]) => decisionsMock(...args),
  listAcceptedRecommendations: (...args: unknown[]) => acceptedMock(...args),
}));

const { readCommercialInterventions } = await import("./intervention-service");

const OWNER = {
  id: "owner-1",
  workspace: {
    id: "ws-1",
    role: "OWNER",
    modules: ["budget", "micro-business", "agents"],
  },
} as unknown as SessionUser;

const NOW = new Date("2026-12-15T10:00:00.000Z");

const RECOMMENDATION: InterventionRecommendation = {
  kind: COMMERCIAL_INTERVENTION_KIND,
  subjectKey: "SCOPE_REVIEW|p1|EUR",
  periodKey: "2026-12",
  formulaVersion: 1,
  confidence: "LOW",
  intervention: "SCOPE_REVIEW",
  projectId: "p1",
  clientId: "c1",
  currency: "EUR",
  proposedAction: {
    type: COMMERCIAL_INTERVENTION_KIND,
    intervention: "SCOPE_REVIEW",
    subjectId: "p1",
    currency: "EUR",
    observedValue: "15.0",
  },
  evidence: {
    type: "SCOPE_REVIEW",
    formulaVersion: 1,
    window: { from: "2026-09-17", to: "2026-12-15", days: 90 },
    thresholds: { marginPercent: "20" },
    projectId: "p1",
    projectName: "Projet Alpha",
    currency: "EUR",
    revenue: "1000.00",
    directCost: "850.00",
    contributionMargin: "150.00",
    marginPercent: "15.0",
    revenueDocuments: 1,
    costEntries: 1,
  },
};

beforeEach(() => {
  listProjectsMock.mockReset().mockResolvedValue([]);
  listClientsMock.mockReset().mockResolvedValue([]);
  listBillingRatesMock.mockReset().mockResolvedValue([]);
  listInternalCostRatesMock.mockReset().mockResolvedValue([]);
  listRevenueMock.mockReset().mockResolvedValue({ documents: [], truncated: false });
  listMappingsMock.mockReset().mockResolvedValue([]);
  profitabilityMock.mockReset().mockResolvedValue({
    projects: [{ id: "p1", name: "Projet Alpha" }],
    revenueDocuments: [],
    costEntries: [],
  });
  listPullRequestsMock
    .mockReset()
    .mockResolvedValue({ pullRequests: [], truncated: false });
  listSignalsMock.mockReset().mockResolvedValue({ signals: [], truncated: false });
  listDraftsMock.mockReset().mockResolvedValue([]);
  decisionsMock.mockReset().mockResolvedValue([]);
  acceptedMock.mockReset().mockResolvedValue([]);
});

describe("readCommercialInterventions", () => {
  it("refuses a role without read-internal-rates before reading anything", async () => {
    const member = {
      id: "member-1",
      workspace: { id: "ws-1", role: "MEMBER", modules: ["micro-business"] },
    } as unknown as SessionUser;

    await expect(readCommercialInterventions(member, NOW)).rejects.toThrow(
      "read-internal-rates",
    );
    expect(listProjectsMock).not.toHaveBeenCalled();
  });

  it("returns the 90-day window and empty data without suggestions", async () => {
    const view = await readCommercialInterventions(OWNER, NOW);

    expect(view.window).toEqual({
      from: "2026-09-17",
      to: "2026-12-15",
      days: 90,
    });
    expect(view.recommendations).toEqual([]);
    expect(view.accepted).toEqual([]);
    expect(view.unavailable).toEqual({
      scope: false,
      billing: false,
      changeRequest: false,
      delivery: false,
      agentsDisabled: false,
    });
  });

  it("disables the rules whose source was truncated or too large", async () => {
    listRevenueMock.mockResolvedValue({ documents: [], truncated: true });
    profitabilityMock.mockRejectedValue(new ProfitabilityInputTooLargeError());
    listPullRequestsMock.mockResolvedValue({ pullRequests: [], truncated: true });
    listSignalsMock.mockResolvedValue({ signals: [], truncated: true });

    const view = await readCommercialInterventions(OWNER, NOW);

    expect(view.unavailable).toEqual({
      scope: true,
      billing: true,
      changeRequest: true,
      delivery: true,
      agentsDisabled: false,
    });
    expect(view.recommendations).toEqual([]);
  });

  it("skips rework signals when the agents module is inactive", async () => {
    const withoutAgents = {
      id: "owner-1",
      workspace: {
        id: "ws-1",
        role: "OWNER",
        modules: ["budget", "micro-business"],
      },
    } as unknown as SessionUser;

    const view = await readCommercialInterventions(withoutAgents, NOW);

    expect(listSignalsMock).not.toHaveBeenCalled();
    expect(view.unavailable.agentsDisabled).toBe(true);
  });

  it("lists accepted recommendations with their draft and hides current decisions", async () => {
    decisionsMock.mockResolvedValue([
      {
        id: "rec-1",
        userId: "owner-1",
        kind: "COMMERCIAL_INTERVENTION",
        subjectKey: RECOMMENDATION.subjectKey,
        periodKey: "2026-12",
        formulaVersion: 1,
        confidence: "LOW",
        evidence: RECOMMENDATION.evidence,
        proposedAction: RECOMMENDATION.proposedAction,
        previousState: { createdDraftId: "draft-1" },
        status: "ACCEPTED",
        snoozedUntil: null,
        decidedAt: new Date("2026-12-10T10:00:00.000Z"),
        undoneAt: null,
        outcomeCode: null,
        outcomeEvidence: null,
        outcomeRecordedAt: null,
      },
    ]);
    acceptedMock.mockResolvedValue([
      {
        id: "rec-1",
        kind: "COMMERCIAL_INTERVENTION",
        subjectKey: RECOMMENDATION.subjectKey,
        periodKey: "2026-12",
        formulaVersion: 1,
        confidence: "LOW",
        evidence: RECOMMENDATION.evidence,
        proposedAction: RECOMMENDATION.proposedAction,
        previousState: { createdDraftId: "draft-1" },
        status: "ACCEPTED",
        snoozedUntil: null,
        decidedAt: new Date("2026-12-10T10:00:00.000Z"),
        undoneAt: null,
        outcomeCode: null,
        outcomeEvidence: null,
        outcomeRecordedAt: null,
        userId: "owner-1",
      },
    ]);
    listDraftsMock.mockResolvedValue([
      {
        id: "draft-1",
        recommendationId: "rec-1",
        projectId: "p1",
        clientId: "c1",
        currency: "EUR",
        kind: "NOTE",
        title: "Note — revue de périmètre — Projet Alpha",
        body: "Corps",
        createdAt: new Date("2026-12-10T10:00:00.000Z"),
      },
    ]);

    const view = await readCommercialInterventions(OWNER, NOW);

    expect(view.accepted).toHaveLength(1);
    expect(view.accepted[0]).toMatchObject({
      id: "rec-1",
      intervention: "SCOPE_REVIEW",
      draft: {
        id: "draft-1",
        kind: "NOTE",
        title: "Note — revue de périmètre — Projet Alpha",
      },
    });
    expect(view.recommendations).toEqual([]);
  });
});
