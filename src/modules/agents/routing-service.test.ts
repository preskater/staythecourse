import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecommendationDecisionRecord } from "@/modules/recommendations/domain";
import {
  buildModelRoutingRecommendations,
  type ModelRoutingRecommendation,
  type RoutingRunInput,
} from "./routing";

/**
 * Reading routing recommendations (M17-03): period decisions hide/re-open proposals,
 * accepted routing outcomes observe post-acceptance runs once, and a truncated history
 * computes nothing. Fictitious data only.
 */
const runsMock = vi.fn();
const decisionsMock = vi.fn();
const acceptedMock = vi.fn();
const recordOutcomeMock = vi.fn();
const auditMock = vi.fn();

vi.mock("./repository", () => ({
  listRoutingRuns: (...args: unknown[]) => runsMock(...args),
}));
vi.mock("@/modules/recommendations/repository", () => ({
  listRecommendationDecisions: (...args: unknown[]) => decisionsMock(...args),
  listAcceptedRecommendations: (...args: unknown[]) => acceptedMock(...args),
  recordRecommendationOutcome: (...args: unknown[]) => recordOutcomeMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));

const { readModelRoutingRecommendations } = await import("./routing-service");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };

function targetRun(index: number, createdAt: Date): RoutingRunInput {
  return {
    runId: `cheap-post-${index}`,
    taskType: "IMPLEMENTATION",
    result: "SUCCEEDED",
    outcome: "ACCEPTED",
    createdAt,
    provider: "openai",
    model: "cheap",
    agentId: "agent-1",
    agentName: "Revue",
    version: 1,
    costs: [{ amount: "5.00", currency: "EUR" }],
  };
}

const BASELINE_RUNS: RoutingRunInput[] = [
  ...Array.from({ length: 5 }, (_, index) => ({
    runId: `expensive-${index}`,
    taskType: "IMPLEMENTATION" as const,
    result: "SUCCEEDED" as const,
    outcome: "ACCEPTED" as const,
    createdAt: new Date("2026-11-01T10:00:00.000Z"),
    provider: "anthropic",
    model: "expensive",
    agentId: "agent-1",
    agentName: "Revue",
    version: 1,
    costs: [{ amount: "10.00", currency: "EUR" }],
  })),
  ...Array.from({ length: 5 }, (_, index) => ({
    runId: `cheap-${index}`,
    taskType: "IMPLEMENTATION" as const,
    result: "SUCCEEDED" as const,
    outcome: "ACCEPTED" as const,
    createdAt: new Date("2026-11-01T10:00:00.000Z"),
    provider: "openai",
    model: "cheap",
    agentId: "agent-1",
    agentName: "Revue",
    version: 1,
    costs: [{ amount: "5.00", currency: "EUR" }],
  })),
];

const RECOMMENDATION: ModelRoutingRecommendation = buildModelRoutingRecommendations({
  periodKey: "2026-11",
  runs: BASELINE_RUNS,
}).recommendations[0];

function decision(
  overrides: Partial<RecommendationDecisionRecord> = {},
): RecommendationDecisionRecord {
  return {
    id: "rec-1",
    userId: "user-1",
    kind: "MODEL_ROUTING",
    subjectKey: RECOMMENDATION.subjectKey,
    periodKey: "2026-11",
    formulaVersion: 1,
    confidence: "LOW",
    evidence: RECOMMENDATION.evidence,
    proposedAction: RECOMMENDATION.proposedAction,
    previousState: null,
    status: "ACCEPTED",
    snoozedUntil: null,
    decidedAt: new Date("2026-11-15T10:00:00.000Z"),
    undoneAt: null,
    outcomeCode: null,
    outcomeEvidence: null,
    outcomeRecordedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  runsMock.mockReset().mockResolvedValue({ runs: BASELINE_RUNS, truncated: false });
  decisionsMock.mockReset().mockResolvedValue([]);
  acceptedMock.mockReset().mockResolvedValue([]);
  recordOutcomeMock.mockReset().mockResolvedValue(true);
  auditMock.mockReset().mockResolvedValue(undefined);
});

describe("readModelRoutingRecommendations", () => {
  it("returns open proposals attributed to the current month", async () => {
    const read = await readModelRoutingRecommendations(
      VIEWER,
      new Date("2026-11-15T10:00:00.000Z"),
    );

    expect(read.truncated).toBe(false);
    expect(read.set?.periodKey).toBe("2026-11");
    expect(read.set?.recommendations).toHaveLength(1);
    expect(read.set?.recommendations[0].subjectKey).toBe(RECOMMENDATION.subjectKey);
    expect(read.set?.accepted).toEqual([]);
  });

  it("hides a snoozed proposal until its deadline, then re-opens it", async () => {
    decisionsMock.mockResolvedValue([
      decision({ status: "SNOOZED", snoozedUntil: new Date("2026-11-22T10:00:00.000Z") }),
    ]);

    const before = await readModelRoutingRecommendations(
      VIEWER,
      new Date("2026-11-15T10:00:00.000Z"),
    );
    expect(before.set?.recommendations).toEqual([]);

    const after = await readModelRoutingRecommendations(
      VIEWER,
      new Date("2026-11-22T10:00:00.000Z"),
    );
    expect(after.set?.recommendations).toHaveLength(1);
  });

  it("returns no set on a truncated run history", async () => {
    runsMock.mockResolvedValue({ runs: [], truncated: true });

    const read = await readModelRoutingRecommendations(VIEWER);

    expect(read).toEqual({ set: null, truncated: true });
  });

  it("records an accepted routing outcome once enough post-acceptance runs exist", async () => {
    decisionsMock.mockResolvedValue([decision()]);
    acceptedMock.mockResolvedValue([decision()]);
    runsMock.mockResolvedValue({
      runs: [
        ...BASELINE_RUNS,
        ...Array.from({ length: 5 }, (_, index) =>
          targetRun(index, new Date("2026-11-20T10:00:00.000Z")),
        ),
      ],
      truncated: false,
    });

    const read = await readModelRoutingRecommendations(
      VIEWER,
      new Date("2026-11-20T10:00:00.000Z"),
    );

    expect(read.set?.accepted).toHaveLength(1);
    expect(read.set?.accepted[0].outcome?.code).toBe("CONFIRMED");
    expect(read.set?.accepted[0].outcome?.evidence).toMatchObject({
      target: { provider: "openai", model: "cheap" },
      knownOutcomes: 5,
      accepted: 5,
      costPerSuccess: "5.00",
      baselineCostPerSuccess: "10.00",
      savingPercent: "50.0",
    });
    expect(recordOutcomeMock).toHaveBeenCalledWith(
      VIEWER,
      "rec-1",
      expect.objectContaining({ code: "CONFIRMED" }),
    );
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: null,
      action: "recommendation.outcome",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "MODEL_ROUTING", result: "CONFIRMED" },
    });
  });

  it("leaves the outcome unrecorded when post-acceptance samples are insufficient", async () => {
    decisionsMock.mockResolvedValue([decision()]);
    acceptedMock.mockResolvedValue([decision()]);

    const read = await readModelRoutingRecommendations(
      VIEWER,
      new Date("2026-11-20T10:00:00.000Z"),
    );

    expect(read.set?.accepted[0].outcome).toBeNull();
    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("returns a recorded outcome without measuring again", async () => {
    decisionsMock.mockResolvedValue([decision()]);
    acceptedMock.mockResolvedValue([
      decision({
        outcomeCode: "NOT_CONFIRMED",
        outcomeEvidence: {
          taskType: "IMPLEMENTATION",
          currency: "EUR",
          target: { provider: "openai", model: "cheap" },
          knownOutcomes: 5,
          accepted: 4,
          acceptancePercent: "80.0",
          costSamples: 5,
          costPerSuccess: "5.00",
          baselineAcceptancePercent: "100.0",
          baselineCostPerSuccess: "10.00",
          acceptanceDeltaPoints: "-20.0",
          savingPercent: "50.0",
        },
        outcomeRecordedAt: new Date("2026-11-21T10:00:00.000Z"),
      }),
    ]);

    const read = await readModelRoutingRecommendations(
      VIEWER,
      new Date("2026-11-22T10:00:00.000Z"),
    );

    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(read.set?.accepted[0].outcome?.code).toBe("NOT_CONFIRMED");
    expect(read.set?.accepted[0].outcome?.evidence.acceptancePercent).toBe("80.0");
  });
});
