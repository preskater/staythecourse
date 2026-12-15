import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAiSpendRecommendations,
  type AiSpendRecommendation,
} from "@/modules/ai-costs/recommendations";

/**
 * AI spend threshold actions (M17-02): permission, recomputation guard, exact apply,
 * dismiss/snooze/undo, alert refresh and audit entries without amounts. Fictitious data.
 */
const requireModuleMock = vi.fn();
const readRecommendationsMock = vi.fn();
const applyDecisionMock = vi.fn();
const dismissDecisionMock = vi.fn();
const snoozeDecisionMock = vi.fn();
const undoDecisionMock = vi.fn();
const refreshAlertsMock = vi.fn();
const auditMock = vi.fn();
const revalidatePathMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("@/modules/ai-costs/recommendation-service", () => ({
  readAiSpendRecommendations: (...args: unknown[]) => readRecommendationsMock(...args),
}));
vi.mock("@/modules/ai-costs/repository", () => ({
  applyAiSpendRecommendationDecision: (...args: unknown[]) => applyDecisionMock(...args),
  dismissAiSpendRecommendationDecision: (...args: unknown[]) =>
    dismissDecisionMock(...args),
  snoozeAiSpendRecommendationDecision: (...args: unknown[]) =>
    snoozeDecisionMock(...args),
  undoAiSpendRecommendationDecision: (...args: unknown[]) => undoDecisionMock(...args),
}));
vi.mock("@/modules/alerts/refresh", () => ({
  refreshAlerts: (...args: unknown[]) => refreshAlertsMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const {
  applyAiRecommendationAction,
  dismissAiRecommendationAction,
  snoozeAiRecommendationAction,
  undoAiRecommendationAction,
} = await import("./recommendation-actions");

const OWNER = { id: "owner-1", workspace: { id: "ws-1" } };

const RECOMMENDATION: AiSpendRecommendation = buildAiSpendRecommendations({
  target: { year: 2026, month: 11 },
  history: ["2026-08", "2026-09", "2026-10"].map((monthKey) => ({
    periodStart: new Date(`${monthKey}-01T00:00:00.000Z`),
    amount: new Decimal("100"),
    currency: "EUR" as const,
    sourceProvider: "openai",
    projectId: null,
    clientId: null,
    developerId: null,
    agentId: null,
    tags: [],
  })),
  budgets: [],
  subscriptions: [],
}).recommendations[0];

const VALID_INPUT = {
  dimension: "workspace",
  dimensionValue: "",
  currency: "EUR",
  month: "2026-11",
  proposedAmount: "100.00",
};

function setWith(recommendation: AiSpendRecommendation) {
  return {
    set: {
      recommendations: [recommendation],
      accepted: [],
      insufficientScopes: 0,
      window: { from: "2024-11", to: "2026-10" },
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
  refreshAlertsMock.mockReset().mockResolvedValue({});
  auditMock.mockReset().mockResolvedValue(undefined);
  revalidatePathMock.mockReset();
});

describe("applyAiRecommendationAction", () => {
  it("requires the ai-costs write permission and a valid payload", async () => {
    await applyAiRecommendationAction(VALID_INPUT);
    expect(requireModuleMock).toHaveBeenCalledWith("ai-costs", "write");

    const invalid = await applyAiRecommendationAction({ ...VALID_INPUT, month: "2026-13" });
    expect(invalid.status).toBe("invalid");
    expect(readRecommendationsMock).toHaveBeenCalledTimes(1);
  });

  it("refuses an amount that differs from the recomputed proposal", async () => {
    const result = await applyAiRecommendationAction({
      ...VALID_INPUT,
      proposedAmount: "99.00",
    });

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
    expect(refreshAlertsMock).not.toHaveBeenCalled();
  });

  it("refuses a recommendation no longer available", async () => {
    readRecommendationsMock.mockResolvedValue({ set: null, truncated: false });

    const result = await applyAiRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
  });

  it("applies exactly the proposal, audits it and refreshes alerts", async () => {
    const result = await applyAiRecommendationAction(VALID_INPUT);

    expect(result).toEqual({
      status: "ok",
      message: "Plafond IA ajusté exactement au montant proposé ; la décision est enregistrée.",
    });
    expect(applyDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      {
        recommendation: expect.objectContaining({
          kind: "AI_SPEND_THRESHOLD",
          subjectKey: "workspace||EUR",
          proposedAmount: new Decimal("100"),
        }),
      },
    );
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "recommendation.accept",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "AI_SPEND_THRESHOLD", confidence: "LOW", status: "ACCEPTED" },
    });
    expect(JSON.stringify(auditMock.mock.calls[0])).not.toContain("100");
    expect(refreshAlertsMock).toHaveBeenCalledWith({ workspaceId: "ws-1", userId: "owner-1" });
    expect(revalidatePathMock).toHaveBeenCalledWith("/ai-costs");
    expect(revalidatePathMock).toHaveBeenCalledWith("/alerts");
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard");
  });

  it("reports already-decided and writability failures without auditing", async () => {
    applyDecisionMock.mockResolvedValue({ status: "already" });
    expect((await applyAiRecommendationAction(VALID_INPUT)).status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
    expect(refreshAlertsMock).not.toHaveBeenCalled();

    applyDecisionMock.mockResolvedValue({ status: "budget_not_writable" });
    expect((await applyAiRecommendationAction(VALID_INPUT)).status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("dismissAiRecommendationAction", () => {
  it("records the dismissal and audits it", async () => {
    const result = await dismissAiRecommendationAction({
      dimension: "workspace",
      dimensionValue: "",
      currency: "EUR",
      month: "2026-11",
    });

    expect(result).toEqual({
      status: "ok",
      message: "Recommandation ignorée ; la décision est enregistrée.",
    });
    expect(dismissDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      { recommendation: expect.objectContaining({ subjectKey: "workspace||EUR" }) },
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "recommendation.dismiss",
        metadata: { kind: "AI_SPEND_THRESHOLD", confidence: "LOW", status: "DISMISSED" },
      }),
    );
  });

  it("reports a recommendation already decided", async () => {
    dismissDecisionMock.mockResolvedValue({ status: "already" });

    const result = await dismissAiRecommendationAction({
      dimension: "workspace",
      dimensionValue: "",
      currency: "EUR",
      month: "2026-11",
    });

    expect(result.status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("snoozeAiRecommendationAction", () => {
  it("accepts only the offered durations", async () => {
    const result = await snoozeAiRecommendationAction({
      dimension: "workspace",
      dimensionValue: "",
      currency: "EUR",
      month: "2026-11",
      days: 10,
    });

    expect(result.status).toBe("invalid");
    expect(snoozeDecisionMock).not.toHaveBeenCalled();
  });

  it("snoozes for 7 days from now and audits it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T10:00:00.000Z"));
    try {
      const result = await snoozeAiRecommendationAction({
        dimension: "workspace",
        dimensionValue: "",
        currency: "EUR",
        month: "2026-11",
        days: 7,
      });

      expect(result.status).toBe("ok");
      expect(snoozeDecisionMock).toHaveBeenCalledWith(
        { workspaceId: "ws-1", userId: "owner-1" },
        {
          recommendation: expect.objectContaining({ subjectKey: "workspace||EUR" }),
          snoozedUntil: new Date("2026-11-22T10:00:00.000Z"),
        },
      );
      expect(auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "recommendation.snooze",
          metadata: {
            kind: "AI_SPEND_THRESHOLD",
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

describe("undoAiRecommendationAction", () => {
  it("restores the previous cap, audits it and refreshes alerts", async () => {
    const result = await undoAiRecommendationAction({ id: "rec-1" });

    expect(result).toEqual({
      status: "ok",
      message: "Acceptation annulée : l'état précédent du plafond IA est restauré.",
    });
    expect(requireModuleMock).toHaveBeenCalledWith("ai-costs", "write");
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
      metadata: { kind: "AI_SPEND_THRESHOLD", status: "UNDONE" },
    });
    expect(refreshAlertsMock).toHaveBeenCalled();
    expect(revalidatePathMock).toHaveBeenCalledWith("/ai-costs");
  });

  it("refuses when the cap changed since acceptance and records the refusal", async () => {
    undoDecisionMock.mockResolvedValue({ status: "changed" });

    const result = await undoAiRecommendationAction({ id: "rec-1" });

    expect(result.status).toBe("invalid");
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "recommendation.undo",
        outcome: "REFUSED",
        metadata: { kind: "AI_SPEND_THRESHOLD", result: "CHANGED" },
      }),
    );
    expect(refreshAlertsMock).not.toHaveBeenCalled();
  });

  it("reports unknown or non-accepted recommendations without writing", async () => {
    undoDecisionMock.mockResolvedValue({ status: "not_found" });
    expect((await undoAiRecommendationAction({ id: "missing" })).status).toBe("invalid");

    undoDecisionMock.mockResolvedValue({ status: "not_accepted" });
    expect((await undoAiRecommendationAction({ id: "rec-1" })).status).toBe("invalid");

    expect(auditMock).not.toHaveBeenCalled();
    expect(refreshAlertsMock).not.toHaveBeenCalled();
  });
});
