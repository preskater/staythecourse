import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_METRIC_RUNS } from "./metrics";
import {
  buildModelRoutingRecommendations,
  type ModelRoutingRecommendation,
  type RoutingRunInput,
} from "./routing";

/**
 * Routing persistence (M17-03): bounded workspace-scoped run read with primary-model
 * attribution, and decision writes that record only. Fictitious data only.
 */
const agentRunFindMany = vi.fn();
const recommendationFindUnique = vi.fn();
const recommendationCreate = vi.fn();
const recommendationFindFirst = vi.fn();
const recommendationUpdate = vi.fn();
const recommendationUpdateMany = vi.fn();

const prisma = {
  agentRun: { findMany: (...args: unknown[]) => agentRunFindMany(...args) },
  recommendation: {
    findUnique: (...args: unknown[]) => recommendationFindUnique(...args),
    create: (...args: unknown[]) => recommendationCreate(...args),
    findFirst: (...args: unknown[]) => recommendationFindFirst(...args),
    update: (...args: unknown[]) => recommendationUpdate(...args),
    updateMany: (...args: unknown[]) => recommendationUpdateMany(...args),
  },
  $transaction: (callback: (tx: unknown) => unknown) => callback(prisma),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  listRoutingRuns,
  applyModelRoutingRecommendationDecision,
  dismissModelRoutingRecommendationDecision,
  snoozeModelRoutingRecommendationDecision,
  undoModelRoutingRecommendationDecision,
} = await import("./repository");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    taskType: "IMPLEMENTATION",
    result: "SUCCEEDED",
    outcome: "ACCEPTED",
    createdAt: new Date("2026-11-10T10:00:00.000Z"),
    agentVersion: {
      version: 2,
      modelPolicy: {
        primary: { provider: "anthropic", model: "claude-sonnet" },
        fallbacks: [{ provider: "openai", model: "gpt-fallback" }],
      },
      agent: { id: "agent-1", name: "Revue" },
    },
    costs: [{ costEntry: { amount: "10.00", currency: "EUR" } }],
    ...overrides,
  };
}

function routingRun(
  index: number,
  provider: string,
  model: string,
  cost: string,
): RoutingRunInput {
  return {
    runId: `${model}-${index}`,
    taskType: "IMPLEMENTATION",
    result: "SUCCEEDED",
    outcome: "ACCEPTED",
    createdAt: new Date("2026-11-10T10:00:00.000Z"),
    provider,
    model,
    agentId: "agent-1",
    agentName: "Revue",
    version: 1,
    costs: [{ amount: cost, currency: "EUR" }],
  };
}

const RECOMMENDATION: ModelRoutingRecommendation = buildModelRoutingRecommendations({
  periodKey: "2026-11",
  runs: [
    ...Array.from({ length: 5 }, (_, index) =>
      routingRun(index, "anthropic", "expensive", "10.00"),
    ),
    ...Array.from({ length: 5 }, (_, index) =>
      routingRun(index, "openai", "cheap", "5.00"),
    ),
  ],
}).recommendations[0];

beforeEach(() => {
  agentRunFindMany.mockReset().mockResolvedValue([]);
  recommendationFindUnique.mockReset().mockResolvedValue(null);
  recommendationCreate.mockReset().mockResolvedValue({ id: "rec-1" });
  recommendationFindFirst.mockReset().mockResolvedValue(null);
  recommendationUpdate.mockReset().mockResolvedValue({});
  recommendationUpdateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("listRoutingRuns", () => {
  it("attributes runs to the primary model and never selects initiator or content", async () => {
    agentRunFindMany.mockResolvedValue([row("run-1")]);

    const result = await listRoutingRuns("ws-1");

    expect(result.truncated).toBe(false);
    expect(result.runs).toEqual([
      {
        runId: "run-1",
        taskType: "IMPLEMENTATION",
        result: "SUCCEEDED",
        outcome: "ACCEPTED",
        createdAt: new Date("2026-11-10T10:00:00.000Z"),
        provider: "anthropic",
        model: "claude-sonnet",
        agentId: "agent-1",
        agentName: "Revue",
        version: 2,
        costs: [{ amount: "10.00", currency: "EUR" }],
      },
    ]);
    const call = agentRunFindMany.mock.calls[0][0];
    expect(call.where).toEqual({ workspaceId: "ws-1" });
    expect(call.take).toBe(MAX_METRIC_RUNS + 1);
    expect(JSON.stringify(call.select)).not.toContain("initiator");
    expect(JSON.stringify(call.select)).not.toContain("content");
  });

  it("stops at the bound and reports truncation", async () => {
    agentRunFindMany.mockResolvedValue(
      Array.from({ length: MAX_METRIC_RUNS + 1 }, (_, index) => row(`run-${index}`)),
    );

    const result = await listRoutingRuns("ws-1");

    expect(result.truncated).toBe(true);
    expect(result.runs).toHaveLength(MAX_METRIC_RUNS);
  });
});

describe("routing decisions", () => {
  it("accepts by recording the decision only", async () => {
    const result = await applyModelRoutingRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: "ws-1",
          kind: "MODEL_ROUTING",
          subjectKey: RECOMMENDATION.subjectKey,
          periodKey: "2026-11",
          status: "ACCEPTED",
          confidence: "LOW",
          proposedAction: RECOMMENDATION.proposedAction,
        }),
      }),
    );
    expect(recommendationUpdate).not.toHaveBeenCalled();
  });

  it("refuses a second current decision", async () => {
    recommendationFindUnique.mockResolvedValue({ id: "rec-1", status: "ACCEPTED" });

    const result = await applyModelRoutingRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "already" });
    expect(recommendationCreate).not.toHaveBeenCalled();
  });

  it("records dismissal and snooze without touching any agent configuration", async () => {
    await dismissModelRoutingRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "DISMISSED", snoozedUntil: null }),
      }),
    );

    recommendationCreate.mockClear();
    const snoozedUntil = new Date("2026-11-22T10:00:00.000Z");
    await snoozeModelRoutingRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
      snoozedUntil,
    });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SNOOZED", snoozedUntil }),
      }),
    );
    // The fake client exposes no agent mutation method: nothing else could be written.
    expect(prisma).not.toHaveProperty("agent");
  });
});

describe("undoModelRoutingRecommendationDecision", () => {
  it("re-opens the proposal when the acceptance is the latest decision", async () => {
    recommendationFindFirst.mockResolvedValue({ id: "rec-1", status: "ACCEPTED" });

    const result = await undoModelRoutingRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "ok" });
    expect(recommendationFindFirst).toHaveBeenCalledWith({
      where: { id: "rec-1", workspaceId: "ws-1", kind: "MODEL_ROUTING" },
      select: { id: true, status: true },
    });
    expect(recommendationUpdateMany).toHaveBeenCalledWith({
      where: { id: "rec-1", workspaceId: "ws-1", status: "ACCEPTED" },
      data: { status: "UNDONE", undoneAt: expect.any(Date), userId: "user-1" },
    });
  });

  it("reports unknown or non-accepted recommendations", async () => {
    expect(await undoModelRoutingRecommendationDecision(VIEWER, "missing")).toEqual({
      status: "not_found",
    });

    recommendationFindFirst.mockResolvedValue({ id: "rec-1", status: "DISMISSED" });
    expect(await undoModelRoutingRecommendationDecision(VIEWER, "rec-1")).toEqual({
      status: "not_accepted",
    });
    expect(recommendationUpdateMany).not.toHaveBeenCalled();
  });
});
