import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetRecommendation } from "@/modules/budget/recommendations";

/**
 * What these tests pin down: the action recomputes the proposal from the session,
 * refuses a stale or forged amount, applies exactly the displayed value (or creates a
 * shared envelope), and records accept / dismiss / snooze / undo decisions with audit
 * entries that never carry an amount or a category name. Fictitious data only.
 */
const requireModuleMock = vi.fn();
const readRecommendationsMock = vi.fn();
const findBudgetByPeriodMock = vi.fn();
const applyDecisionMock = vi.fn();
const dismissDecisionMock = vi.fn();
const snoozeDecisionMock = vi.fn();
const undoDecisionMock = vi.fn();
const auditMock = vi.fn();
const revalidatePathMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("@/modules/budget/recommendation-service", () => ({
  readBudgetRecommendations: (...args: unknown[]) => readRecommendationsMock(...args),
}));
vi.mock("@/modules/budget/repository", () => ({
  findBudgetByPeriod: (...args: unknown[]) => findBudgetByPeriodMock(...args),
  applyBudgetRecommendationDecision: (...args: unknown[]) => applyDecisionMock(...args),
  dismissBudgetRecommendationDecision: (...args: unknown[]) =>
    dismissDecisionMock(...args),
  snoozeBudgetRecommendationDecision: (...args: unknown[]) => snoozeDecisionMock(...args),
  undoBudgetRecommendationDecision: (...args: unknown[]) => undoDecisionMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const {
  applyRecommendationAction,
  dismissRecommendationAction,
  snoozeRecommendationAction,
  undoRecommendationAction,
} = await import("./recommendation-actions");

const OWNER = { id: "owner-1", workspace: { id: "ws-1" } };

const EVIDENCE: BudgetRecommendation["evidence"] = {
  formulaVersion: 2,
  windowMonths: 24,
  windowFrom: "2024-11",
  windowTo: "2026-10",
  sampleMonths: ["2026-05", "2026-06", "2026-07"],
  monthlyTotals: ["100.00", "100.00", "100.00"],
  median: "100.00",
  average: "100.00",
  min: "100.00",
  max: "100.00",
  trend: "stable",
  trendPercent: "0.0",
  aboveBudgetMonths: null,
  currentBudget: null,
  baseline: "100.00",
  seasonal: {
    applied: false,
    targetMonth: "11",
    sameMonthSamples: [],
    sameMonthMedian: null,
    status: "insufficient-samples",
  },
  recurringTotal: "0.00",
  recurringCount: 0,
  recurringApplied: false,
};

const RECOMMENDATION: BudgetRecommendation = {
  kind: "BUDGET_ENVELOPE",
  subjectKey: "cat-1|EUR",
  periodKey: "2026-11",
  formulaVersion: 2,
  confidence: "LOW",
  categoryId: "cat-1",
  categoryName: "Courses",
  categoryKind: "EXPENSE",
  currency: "EUR",
  targetYear: 2026,
  targetMonth: 11,
  proposedAmount: new Decimal("100"),
  currentBudget: null,
  proposedAction: {
    type: "BUDGET_ENVELOPE",
    categoryId: "cat-1",
    categoryName: "Courses",
    categoryKind: "EXPENSE",
    currency: "EUR",
    year: 2026,
    month: 11,
    amount: "100.00",
  },
  evidence: EVIDENCE,
};

const VALID_INPUT = {
  categoryId: "cat-1",
  currency: "EUR",
  month: "2026-11",
  proposedAmount: "100.00",
};

function setWith(recommendation: BudgetRecommendation) {
  return {
    set: {
      recommendations: [recommendation],
      accepted: [],
      insufficientCategories: 0,
      window: { from: "2026-05", to: "2026-10" },
    },
    truncated: false,
  };
}

beforeEach(() => {
  requireModuleMock.mockReset().mockResolvedValue(OWNER);
  readRecommendationsMock.mockReset().mockResolvedValue(setWith(RECOMMENDATION));
  findBudgetByPeriodMock.mockReset().mockResolvedValue(null);
  applyDecisionMock.mockReset().mockResolvedValue({ status: "ok", recommendationId: "rec-1" });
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

describe("applyRecommendationAction", () => {
  it("requires the budget write permission and a valid payload", async () => {
    await applyRecommendationAction(VALID_INPUT);
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write");

    const invalid = await applyRecommendationAction({ ...VALID_INPUT, month: "2026-13" });
    expect(invalid.status).toBe("invalid");
    expect(readRecommendationsMock).toHaveBeenCalledTimes(1);
  });

  it("refuses an amount that differs from the recomputed proposal", async () => {
    const result = await applyRecommendationAction({
      ...VALID_INPUT,
      proposedAmount: "99.00",
    });

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("refuses a recommendation that is no longer available", async () => {
    readRecommendationsMock.mockResolvedValue({ set: null, truncated: false });

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
  });

  it("applies exactly the proposal to the existing shared envelope and audits the decision", async () => {
    readRecommendationsMock.mockResolvedValue(
      setWith({
        ...RECOMMENDATION,
        currentBudget: { id: "budget-1", amount: new Decimal("120"), userId: "user-a" },
      }),
    );

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result).toEqual({
      status: "ok",
      message: "Budget ajusté exactement au montant proposé ; la décision est enregistrée.",
    });
    expect(applyDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      {
        recommendation: expect.objectContaining({
          kind: "BUDGET_ENVELOPE",
          subjectKey: "cat-1|EUR",
          periodKey: "2026-11",
          proposedAmount: new Decimal("100"),
          currentBudget: {
            id: "budget-1",
            amount: new Decimal("120"),
            userId: "user-a",
          },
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
      metadata: { kind: "BUDGET_ENVELOPE", confidence: "LOW", status: "ACCEPTED" },
    });
    expect(JSON.stringify(auditMock.mock.calls[0])).not.toContain("100");
    expect(JSON.stringify(auditMock.mock.calls[0])).not.toContain("Courses");
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
  });

  it("creates a shared envelope when none exists", async () => {
    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("ok");
    expect(findBudgetByPeriodMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      { categoryId: "cat-1", year: 2026, month: 11, currency: "EUR" },
    );
    expect(applyDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      {
        recommendation: expect.objectContaining({
          currentBudget: null,
          proposedAmount: new Decimal("100"),
        }),
      },
    );
  });

  it("refuses to create when the member already has a budget for the period", async () => {
    findBudgetByPeriodMock.mockResolvedValue({
      id: "own-budget",
      canChangeScope: true,
    });

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
  });

  it("ignores another member's read-only budget for the same period", async () => {
    findBudgetByPeriodMock.mockResolvedValue({
      id: "foreign-read-only-budget",
      canChangeScope: false,
    });

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("ok");
    expect(applyDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      { recommendation: expect.objectContaining({ currentBudget: null }) },
    );
  });

  it("reports a decision recorded by someone else first", async () => {
    applyDecisionMock.mockResolvedValue({ status: "already" });

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("reports an envelope that is no longer writable", async () => {
    applyDecisionMock.mockResolvedValue({ status: "budget_not_writable" });

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("dismissRecommendationAction", () => {
  it("records the dismissal without touching a budget and audits it", async () => {
    const result = await dismissRecommendationAction({
      categoryId: "cat-1",
      currency: "EUR",
      month: "2026-11",
    });

    expect(result).toEqual({
      status: "ok",
      message: "Recommandation ignorée ; la décision est enregistrée.",
    });
    expect(dismissDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      { recommendation: expect.objectContaining({ subjectKey: "cat-1|EUR" }) },
    );
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "recommendation.dismiss",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "BUDGET_ENVELOPE", confidence: "LOW", status: "DISMISSED" },
    });
    expect(applyDecisionMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
  });

  it("reports a recommendation already decided", async () => {
    dismissDecisionMock.mockResolvedValue({ status: "already" });

    const result = await dismissRecommendationAction({
      categoryId: "cat-1",
      currency: "EUR",
      month: "2026-11",
    });

    expect(result.status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("snoozeRecommendationAction", () => {
  it("accepts only the offered durations (7 or 30 days)", async () => {
    const result = await snoozeRecommendationAction({
      categoryId: "cat-1",
      currency: "EUR",
      month: "2026-11",
      days: 10,
    });

    expect(result.status).toBe("invalid");
    expect(snoozeDecisionMock).not.toHaveBeenCalled();
  });

  it("snoozes for 7 days from now, audits it and reports the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T10:00:00.000Z"));
    try {
      const result = await snoozeRecommendationAction({
        categoryId: "cat-1",
        currency: "EUR",
        month: "2026-11",
        days: 7,
      });

      expect(result).toEqual({
        status: "ok",
        message:
          "Recommandation reportée de 7 jours ; elle réapparaîtra après cette échéance.",
      });
      expect(snoozeDecisionMock).toHaveBeenCalledWith(
        { workspaceId: "ws-1", userId: "owner-1" },
        {
          recommendation: expect.objectContaining({ subjectKey: "cat-1|EUR" }),
          snoozedUntil: new Date("2026-11-22T10:00:00.000Z"),
        },
      );
      expect(auditMock).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        actorId: "owner-1",
        action: "recommendation.snooze",
        entityType: "RECOMMENDATION",
        entityId: "rec-1",
        outcome: "SUCCESS",
        metadata: {
          kind: "BUDGET_ENVELOPE",
          confidence: "LOW",
          status: "SNOOZED",
          days: 7,
        },
      });
      expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("undoRecommendationAction", () => {
  it("requires the budget write permission and a valid id", async () => {
    const result = await undoRecommendationAction({ id: "   " });

    expect(result.status).toBe("invalid");
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write");
    expect(undoDecisionMock).not.toHaveBeenCalled();
  });

  it("restores the previous state and audits the undo", async () => {
    const result = await undoRecommendationAction({ id: "rec-1" });

    expect(result).toEqual({
      status: "ok",
      message: "Acceptation annulée : l'état précédent du budget est restauré.",
    });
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
      metadata: { kind: "BUDGET_ENVELOPE", status: "UNDONE" },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
    expect(revalidatePathMock).toHaveBeenCalledWith("/dashboard");
  });

  it("refuses when the budget changed since acceptance, and records the refusal", async () => {
    undoDecisionMock.mockResolvedValue({ status: "changed" });

    const result = await undoRecommendationAction({ id: "rec-1" });

    expect(result.status).toBe("invalid");
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "recommendation.undo",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "REFUSED",
      metadata: { kind: "BUDGET_ENVELOPE", result: "CHANGED" },
    });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("refuses an unknown or non-accepted recommendation without writing", async () => {
    undoDecisionMock.mockResolvedValue({ status: "not_found" });
    expect((await undoRecommendationAction({ id: "missing" })).status).toBe("invalid");

    undoDecisionMock.mockResolvedValue({ status: "not_accepted" });
    expect((await undoRecommendationAction({ id: "rec-1" })).status).toBe("invalid");

    expect(auditMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });
});
