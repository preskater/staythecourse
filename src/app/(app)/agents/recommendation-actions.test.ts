import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildModelRoutingRecommendations,
  type ModelRoutingRecommendation,
  type RoutingRunInput,
} from "@/modules/agents/routing";

/**
 * Routing recommendation actions (M17-03): permission, recomputation guard, record-only
 * accept, dismiss/snooze/undo and audit entries with codes only. Fictitious data.
 */
const requireModuleMock = vi.fn();
const readRecommendationsMock = vi.fn();
const applyDecisionMock = vi.fn();
const dismissDecisionMock = vi.fn();
const snoozeDecisionMock = vi.fn();
const undoDecisionMock = vi.fn();
const auditMock = vi.fn();
const revalidatePathMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("@/modules/agents/routing-service", () => ({
  readModelRoutingRecommendations: (...args: unknown[]) => readRecommendationsMock(...args),
}));
vi.mock("@/modules/agents/repository", () => ({
  applyModelRoutingRecommendationDecision: (...args: unknown[]) => applyDecisionMock(...args),
  dismissModelRoutingRecommendationDecision: (...args: unknown[]) =>
    dismissDecisionMock(...args),
  snoozeModelRoutingRecommendationDecision: (...args: unknown[]) =>
    snoozeDecisionMock(...args),
  undoModelRoutingRecommendationDecision: (...args: unknown[]) => undoDecisionMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const {
  applyModelRoutingRecommendationAction,
  dismissModelRoutingRecommendationAction,
  snoozeModelRoutingRecommendationAction,
  undoModelRoutingRecommendationAction,
} = await import("./recommendation-actions");

const OWNER = { id: "owner-1", workspace: { id: "ws-1" } };

function routingRun(index: number, model: string, cost: string): RoutingRunInput {
  return {
    runId: `${model}-${index}`,
    taskType: "IMPLEMENTATION",
    result: "SUCCEEDED",
    outcome: "ACCEPTED",
    createdAt: new Date("2026-11-10T10:00:00.000Z"),
    provider: model === "cheap" ? "openai" : "anthropic",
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
    ...Array.from({ length: 5 }, (_, index) => routingRun(index, "expensive", "10.00")),
    ...Array.from({ length: 5 }, (_, index) => routingRun(index, "cheap", "5.00")),
  ],
}).recommendations[0];

const VALID_APPLY = {
  subjectKey: RECOMMENDATION.subjectKey,
  fromCostPerSuccess: "10.00",
  toCostPerSuccess: "5.00",
};

function setWith(recommendation: ModelRoutingRecommendation) {
  return {
    set: {
      recommendations: [recommendation],
      accepted: [],
      insufficientModels: 0,
      periodKey: "2026-11",
    },
    truncated: false,
  };
}

beforeEach(() => {
  requireModuleMock.mockReset().mockResolvedValue(OWNER);
  readRecommendationsMock.mockReset().mockResolvedValue(setWith(RECOMMENDATION));
  applyDecisionMock
    .mockReset()
    .mockResolvedValue({ status: "ok", recommendationId: "rec-1" });
  dismissDecisionMock
    .mockReset()
    .mockResolvedValue({ status: "ok", recommendationId: "rec-1" });
  snoozeDecisionMock
    .mockReset()
    .mockResolvedValue({ status: "ok", recommendationId: "rec-1" });
  undoDecisionMock.mockReset().mockResolvedValue({ status: "ok" });
  auditMock.mockReset().mockResolvedValue(undefined);
  revalidatePathMock.mockReset();
});

describe("applyModelRoutingRecommendationAction", () => {
  it("requires the agents write permission and a valid payload", async () => {
    await applyModelRoutingRecommendationAction(VALID_APPLY);
    expect(requireModuleMock).toHaveBeenCalledWith("agents", "write");

    const invalid = await applyModelRoutingRecommendationAction({ subjectKey: "" });
    expect(invalid.status).toBe("invalid");
    expect(readRecommendationsMock).toHaveBeenCalledTimes(1);
  });

  it("refuses costs that differ from the recomputed proposal", async () => {
    const result = await applyModelRoutingRecommendationAction({
      ...VALID_APPLY,
      toCostPerSuccess: "4.00",
    });

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("refuses malformed amounts", async () => {
    const result = await applyModelRoutingRecommendationAction({
      ...VALID_APPLY,
      fromCostPerSuccess: "abc",
    });

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
  });

  it("accepts by recording the decision only, audits codes only", async () => {
    const result = await applyModelRoutingRecommendationAction(VALID_APPLY);

    expect(result).toEqual({
      status: "ok",
      message:
        "Décision enregistrée ; aucune configuration d'agent n'a été modifiée.",
    });
    expect(applyDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      { recommendation: expect.objectContaining({ subjectKey: RECOMMENDATION.subjectKey }) },
    );
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "recommendation.accept",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "MODEL_ROUTING", confidence: "LOW", status: "ACCEPTED" },
    });
    const auditPayload = JSON.stringify(auditMock.mock.calls[0]);
    expect(auditPayload).not.toContain("anthropic");
    expect(auditPayload).not.toContain("10.00");
    expect(revalidatePathMock).toHaveBeenCalledWith("/agents");
  });

  it("reports a recommendation already decided", async () => {
    applyDecisionMock.mockResolvedValue({ status: "already" });

    const result = await applyModelRoutingRecommendationAction(VALID_APPLY);

    expect(result.status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("dismiss and snooze actions", () => {
  it("records a dismissal and audits it", async () => {
    const result = await dismissModelRoutingRecommendationAction({
      subjectKey: RECOMMENDATION.subjectKey,
    });

    expect(result).toEqual({
      status: "ok",
      message: "Recommandation ignorée ; la décision est enregistrée.",
    });
    expect(dismissDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      { recommendation: expect.objectContaining({ subjectKey: RECOMMENDATION.subjectKey }) },
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "recommendation.dismiss",
        metadata: { kind: "MODEL_ROUTING", confidence: "LOW", status: "DISMISSED" },
      }),
    );
  });

  it("accepts only the offered snooze durations", async () => {
    const result = await snoozeModelRoutingRecommendationAction({
      subjectKey: RECOMMENDATION.subjectKey,
      days: 10,
    });

    expect(result.status).toBe("invalid");
    expect(snoozeDecisionMock).not.toHaveBeenCalled();
  });

  it("snoozes for 7 days from now and audits it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T10:00:00.000Z"));
    try {
      const result = await snoozeModelRoutingRecommendationAction({
        subjectKey: RECOMMENDATION.subjectKey,
        days: 7,
      });

      expect(result.status).toBe("ok");
      expect(snoozeDecisionMock).toHaveBeenCalledWith(
        { workspaceId: "ws-1", userId: "owner-1" },
        {
          recommendation: expect.objectContaining({
            subjectKey: RECOMMENDATION.subjectKey,
          }),
          snoozedUntil: new Date("2026-11-22T10:00:00.000Z"),
        },
      );
      expect(auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "recommendation.snooze",
          metadata: {
            kind: "MODEL_ROUTING",
            confidence: "LOW",
            status: "SNOOZED",
            days: 7,
          },
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("undoModelRoutingRecommendationAction", () => {
  it("re-opens the accepted recommendation and audits it", async () => {
    const result = await undoModelRoutingRecommendationAction({ id: "rec-1" });

    expect(result).toEqual({
      status: "ok",
      message:
        "Acceptation annulée : la recommandation de routage est de nouveau ouverte.",
    });
    expect(requireModuleMock).toHaveBeenCalledWith("agents", "write");
    expect(undoDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      "rec-1",
    );
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "recommendation.undo",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "MODEL_ROUTING", status: "UNDONE" },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/agents");
  });

  it("reports unknown or non-accepted recommendations without auditing", async () => {
    undoDecisionMock.mockResolvedValue({ status: "not_found" });
    expect((await undoModelRoutingRecommendationAction({ id: "missing" })).status).toBe(
      "invalid",
    );

    undoDecisionMock.mockResolvedValue({ status: "not_accepted" });
    expect((await undoModelRoutingRecommendationAction({ id: "rec-1" })).status).toBe(
      "invalid",
    );

    expect(auditMock).not.toHaveBeenCalled();
  });
});
