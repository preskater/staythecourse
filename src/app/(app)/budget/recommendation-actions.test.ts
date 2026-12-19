import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetRecommendation } from "@/modules/budget/recommendations";

/**
 * What these tests pin down: the action recomputes the proposal from the session,
 * refuses a stale or forged amount, applies exactly the displayed value (or creates a
 * shared envelope), and records both acceptances and dismissals. Fictitious data only.
 */
const requireModuleMock = vi.fn();
const readRecommendationsMock = vi.fn();
const findBudgetByPeriodMock = vi.fn();
const applyDecisionMock = vi.fn();
const dismissDecisionMock = vi.fn();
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
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const { applyRecommendationAction, dismissRecommendationAction } = await import(
  "./recommendation-actions"
);

const OWNER = { id: "owner-1", workspace: { id: "ws-1" } };

const EVIDENCE: BudgetRecommendation["evidence"] = {
  formulaVersion: 1,
  windowMonths: 6,
  windowFrom: "2026-05",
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
};

const RECOMMENDATION: BudgetRecommendation = {
  categoryId: "cat-1",
  categoryName: "Courses",
  categoryKind: "EXPENSE",
  currency: "EUR",
  targetYear: 2026,
  targetMonth: 11,
  proposedAmount: new Decimal("100"),
  currentBudget: null,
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
  applyDecisionMock.mockReset().mockResolvedValue("ok");
  dismissDecisionMock.mockReset().mockResolvedValue("ok");
  revalidatePathMock.mockReset();
});

describe("applyRecommendationAction", () => {
  it("requires the budget write permission and a valid payload", async () => {
    await applyRecommendationAction(VALID_INPUT);
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write-financial");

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

  it("applies exactly the proposal to the existing shared envelope", async () => {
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
      expect.objectContaining({
        categoryId: "cat-1",
        currency: "EUR",
        targetYear: 2026,
        targetMonth: 11,
        formulaVersion: 1,
        proposedAmount: new Decimal("100"),
        previousAmount: new Decimal("120"),
        budgetId: "budget-1",
      }),
    );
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
      expect.objectContaining({ budgetId: null, proposedAmount: new Decimal("100") }),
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
      expect.objectContaining({ budgetId: null }),
    );
  });

  it("reports a decision recorded by someone else first", async () => {
    applyDecisionMock.mockResolvedValue("already");

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("invalid");
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("reports an envelope that is no longer writable", async () => {
    applyDecisionMock.mockResolvedValue("budget_not_writable");

    const result = await applyRecommendationAction(VALID_INPUT);

    expect(result.status).toBe("invalid");
  });
});

describe("dismissRecommendationAction", () => {
  it("records the dismissal without touching a budget", async () => {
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
      expect.objectContaining({
        categoryId: "cat-1",
        currency: "EUR",
        targetYear: 2026,
        targetMonth: 11,
        formulaVersion: 1,
        proposedAmount: new Decimal("100"),
      }),
    );
    expect(applyDecisionMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
  });

  it("reports a recommendation already decided", async () => {
    dismissDecisionMock.mockResolvedValue("already");

    const result = await dismissRecommendationAction({
      categoryId: "cat-1",
      currency: "EUR",
      month: "2026-11",
    });

    expect(result.status).toBe("invalid");
  });
});
