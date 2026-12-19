import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMMERCIAL_INTERVENTION_KIND,
  type InterventionRecommendation,
} from "./interventions";
import {
  MAX_INTERVENTION_PULL_REQUESTS,
  MAX_INTERVENTION_REWORK_SIGNALS,
} from "./interventions.repository";

/**
 * Commercial intervention persistence (M17-05): bounded workspace-scoped reads, and
 * accept/dismiss/snooze/undo where accepting creates one draft in the same transaction.
 * Fictitious data only.
 */
const recommendationFindUnique = vi.fn();
const recommendationCreate = vi.fn();
const recommendationUpdate = vi.fn();
const recommendationFindFirst = vi.fn();
const recommendationUpdateMany = vi.fn();
const draftCreate = vi.fn();
const draftDeleteMany = vi.fn();
const draftFindMany = vi.fn();
const pullRequestFindMany = vi.fn();
const signalFindMany = vi.fn();

const prisma = {
  recommendation: {
    findUnique: (...args: unknown[]) => recommendationFindUnique(...args),
    create: (...args: unknown[]) => recommendationCreate(...args),
    update: (...args: unknown[]) => recommendationUpdate(...args),
    findFirst: (...args: unknown[]) => recommendationFindFirst(...args),
    updateMany: (...args: unknown[]) => recommendationUpdateMany(...args),
  },
  interventionDraft: {
    create: (...args: unknown[]) => draftCreate(...args),
    deleteMany: (...args: unknown[]) => draftDeleteMany(...args),
    findMany: (...args: unknown[]) => draftFindMany(...args),
  },
  pullRequestSnapshot: { findMany: (...args: unknown[]) => pullRequestFindMany(...args) },
  agentRunSignal: { findMany: (...args: unknown[]) => signalFindMany(...args) },
  $transaction: (callback: (tx: unknown) => unknown) => callback(prisma),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  applyCommercialInterventionDecision,
  dismissCommercialInterventionDecision,
  snoozeCommercialInterventionDecision,
  undoCommercialInterventionDecision,
  listInterventionPullRequests,
  listInterventionReworkSignals,
  listInterventionDrafts,
} = await import("./interventions.repository");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };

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

const DRAFT = {
  kind: "NOTE" as const,
  title: "Note — revue de périmètre — Projet Alpha",
  body: "Contexte … Aucun envoi automatique.",
  projectId: "p1",
  clientId: "c1",
  currency: "EUR",
};

beforeEach(() => {
  recommendationFindUnique.mockReset().mockResolvedValue(null);
  recommendationCreate.mockReset().mockResolvedValue({ id: "rec-1" });
  recommendationUpdate.mockReset().mockResolvedValue({});
  recommendationFindFirst.mockReset().mockResolvedValue(null);
  recommendationUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  draftCreate.mockReset().mockResolvedValue({ id: "draft-1" });
  draftDeleteMany.mockReset().mockResolvedValue({ count: 1 });
  draftFindMany.mockReset().mockResolvedValue([]);
  pullRequestFindMany.mockReset().mockResolvedValue([]);
  signalFindMany.mockReset().mockResolvedValue([]);
});

describe("bounded reads", () => {
  const range = {
    from: new Date("2026-09-17T00:00:00.000Z"),
    toExclusive: new Date("2026-12-16T00:00:00.000Z"),
  };

  it("reads workspace-scoped pull requests without author, title or content", async () => {
    pullRequestFindMany.mockResolvedValue([
      {
        repository: "acme/api",
        providerUpdatedAt: new Date("2026-11-10T10:00:00.000Z"),
        reviewsCount: 1,
        commitsCount: 1,
        firstReviewAt: new Date("2026-11-02T10:00:00.000Z"),
        reviews: [{ state: "CHANGES_REQUESTED" }],
        commits: [{ committedAt: new Date("2026-11-03T10:00:00.000Z") }],
      },
    ]);

    const result = await listInterventionPullRequests("ws-1", range);

    expect(result.truncated).toBe(false);
    expect(result.pullRequests[0]).toEqual({
      repository: "acme/api",
      providerUpdatedAt: new Date("2026-11-10T10:00:00.000Z"),
      reviewsCount: 1,
      commitsCount: 1,
      firstReviewAt: new Date("2026-11-02T10:00:00.000Z"),
      reviews: [{ state: "CHANGES_REQUESTED" }],
      commits: [{ committedAt: new Date("2026-11-03T10:00:00.000Z") }],
    });
    const call = pullRequestFindMany.mock.calls[0][0];
    expect(call.where).toEqual({
      connection: { workspaceId: "ws-1" },
      providerUpdatedAt: { gte: range.from, lt: range.toExclusive },
    });
    expect(call.take).toBe(MAX_INTERVENTION_PULL_REQUESTS + 1);
    expect(JSON.stringify(call.select)).not.toContain("authorLogin");
    expect(JSON.stringify(call.select)).not.toContain("title");
    expect(JSON.stringify(call.select)).not.toContain("content");
  });

  it("reads rework signals with their linked PR repositories only", async () => {
    signalFindMany.mockResolvedValue([
      {
        kind: "REVERT",
        url: "https://example.test/revert/1",
        createdAt: new Date("2026-11-10T10:00:00.000Z"),
        run: {
          pullRequests: [
            { pullRequest: { repository: "acme/api" } },
            { pullRequest: { repository: "acme/api" } },
            { pullRequest: { repository: "acme/web" } },
          ],
        },
      },
    ]);

    const result = await listInterventionReworkSignals("ws-1", range);

    expect(result.signals[0]).toEqual({
      kind: "REVERT",
      url: "https://example.test/revert/1",
      createdAt: new Date("2026-11-10T10:00:00.000Z"),
      repositories: ["acme/api", "acme/web"],
    });
    const call = signalFindMany.mock.calls[0][0];
    expect(call.where).toMatchObject({
      run: { workspaceId: "ws-1" },
      kind: { in: ["REVERT", "DEFECT", "ROLLBACK"] },
    });
    expect(call.take).toBe(MAX_INTERVENTION_REWORK_SIGNALS + 1);
    const selected = JSON.stringify(call.select);
    expect(selected).not.toContain("initiator");
    expect(selected).not.toContain("agentName");
    expect(selected).not.toContain("name\":true");
  });

  it("reports truncation and filters drafts by workspace and recommendations", async () => {
    pullRequestFindMany.mockResolvedValue(
      Array.from({ length: MAX_INTERVENTION_PULL_REQUESTS + 1 }, () => ({
        repository: "acme/api",
        providerUpdatedAt: new Date("2026-11-10T10:00:00.000Z"),
        reviewsCount: 0,
        commitsCount: 0,
        firstReviewAt: null,
        reviews: [],
        commits: [],
      })),
    );
    const truncated = await listInterventionPullRequests("ws-1", range);
    expect(truncated.truncated).toBe(true);
    expect(truncated.pullRequests).toHaveLength(MAX_INTERVENTION_PULL_REQUESTS);

    draftFindMany.mockResolvedValue([
      {
        id: "draft-1",
        recommendationId: "rec-1",
        projectId: "p1",
        clientId: "c1",
        currency: "EUR",
        kind: "NOTE",
        title: "Note",
        body: "Corps",
        createdAt: new Date("2026-12-01T10:00:00.000Z"),
      },
    ]);
    const drafts = await listInterventionDrafts(VIEWER, ["rec-1"]);
    expect(drafts[0].kind).toBe("NOTE");
    expect(draftFindMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      recommendationId: { in: ["rec-1"] },
    });
  });
});

describe("decisions and drafts", () => {
  it("accepts by writing the decision and its draft together", async () => {
    const result = await applyCommercialInterventionDecision(VIEWER, {
      recommendation: RECOMMENDATION,
      draft: DRAFT,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1", draftId: "draft-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: "ws-1",
          kind: "COMMERCIAL_INTERVENTION",
          subjectKey: RECOMMENDATION.subjectKey,
          status: "ACCEPTED",
        }),
      }),
    );
    expect(draftCreate).toHaveBeenCalledWith({
      data: {
        workspaceId: "ws-1",
        recommendationId: "rec-1",
        projectId: "p1",
        clientId: "c1",
        currency: "EUR",
        kind: "NOTE",
        title: DRAFT.title,
        body: DRAFT.body,
        createdById: "user-1",
      },
      select: { id: true },
    });
    expect(recommendationUpdate).toHaveBeenCalledWith({
      where: { id: "rec-1" },
      data: { previousState: { createdDraftId: "draft-1" } },
    });
  });

  it("refuses a second decision without creating another draft", async () => {
    recommendationFindUnique.mockResolvedValue({ id: "rec-1", status: "ACCEPTED" });

    const result = await applyCommercialInterventionDecision(VIEWER, {
      recommendation: RECOMMENDATION,
      draft: DRAFT,
    });

    expect(result).toEqual({ status: "already" });
    expect(draftCreate).not.toHaveBeenCalled();
  });

  it("dismisses and snoozes without creating a draft", async () => {
    await dismissCommercialInterventionDecision(VIEWER, { recommendation: RECOMMENDATION });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "DISMISSED" }),
      }),
    );

    recommendationCreate.mockClear();
    const snoozedUntil = new Date("2026-12-22T10:00:00.000Z");
    await snoozeCommercialInterventionDecision(VIEWER, {
      recommendation: RECOMMENDATION,
      snoozedUntil,
    });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SNOOZED", snoozedUntil }),
      }),
    );
    expect(draftCreate).not.toHaveBeenCalled();
  });

  it("undoes strictly by deleting the created draft and re-opening the proposal", async () => {
    recommendationFindFirst.mockResolvedValue({
      id: "rec-1",
      status: "ACCEPTED",
      previousState: { createdDraftId: "draft-1" },
    });

    const result = await undoCommercialInterventionDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "ok", deletedDraftId: "draft-1" });
    expect(draftDeleteMany).toHaveBeenCalledWith({
      where: { id: "draft-1", workspaceId: "ws-1", recommendationId: "rec-1" },
    });
    expect(recommendationUpdateMany).toHaveBeenCalledWith({
      where: { id: "rec-1", workspaceId: "ws-1", status: "ACCEPTED" },
      data: { status: "UNDONE", undoneAt: expect.any(Date), userId: "user-1" },
    });
  });

  it("refuses undo when the draft is missing or the decision is not accepted", async () => {
    recommendationFindFirst.mockResolvedValue({
      id: "rec-1",
      status: "ACCEPTED",
      previousState: { createdDraftId: "draft-1" },
    });
    draftDeleteMany.mockResolvedValue({ count: 0 });

    expect(await undoCommercialInterventionDecision(VIEWER, "rec-1")).toEqual({
      status: "changed",
    });
    expect(recommendationUpdateMany).not.toHaveBeenCalled();

    draftDeleteMany.mockResolvedValue({ count: 1 });
    recommendationFindFirst.mockResolvedValue({
      id: "rec-1",
      status: "ACCEPTED",
      previousState: {},
    });
    expect(await undoCommercialInterventionDecision(VIEWER, "rec-1")).toEqual({
      status: "changed",
    });

    recommendationFindFirst.mockResolvedValue(null);
    expect(await undoCommercialInterventionDecision(VIEWER, "missing")).toEqual({
      status: "not_found",
    });

    recommendationFindFirst.mockResolvedValue({
      id: "rec-1",
      status: "DISMISSED",
      previousState: null,
    });
    expect(await undoCommercialInterventionDecision(VIEWER, "rec-1")).toEqual({
      status: "not_accepted",
    });
  });
});
