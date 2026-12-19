import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetRecommendation } from "./recommendations";

/**
 * Recommendation decisions at the persistence boundary (M17-01): accept, dismiss,
 * snooze and the strict undo rule. The transaction fake answers row by row, so these
 * tests pin down which budget rows are touched, what snapshot undo saves, and that an
 * acceptance or dismissal already in force is never overwritten. Fictitious data only.
 */
const recommendationFindUnique = vi.fn();
const recommendationFindFirst = vi.fn();
const recommendationCreate = vi.fn();
const recommendationUpdate = vi.fn();
const recommendationUpdateMany = vi.fn();
const budgetUpdateMany = vi.fn();
const budgetCreate = vi.fn();
const budgetDeleteMany = vi.fn();

const prisma = {
  recommendation: {
    findUnique: (...args: unknown[]) => recommendationFindUnique(...args),
    findFirst: (...args: unknown[]) => recommendationFindFirst(...args),
    create: (...args: unknown[]) => recommendationCreate(...args),
    update: (...args: unknown[]) => recommendationUpdate(...args),
    updateMany: (...args: unknown[]) => recommendationUpdateMany(...args),
  },
  budget: {
    updateMany: (...args: unknown[]) => budgetUpdateMany(...args),
    create: (...args: unknown[]) => budgetCreate(...args),
    deleteMany: (...args: unknown[]) => budgetDeleteMany(...args),
  },
  $transaction: (callback: (tx: unknown) => unknown) => callback(prisma),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  applyBudgetRecommendationDecision,
  dismissBudgetRecommendationDecision,
  snoozeBudgetRecommendationDecision,
  undoBudgetRecommendationDecision,
} = await import("./repository");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };
const WRITABLE = { OR: [{ scope: "SHARED" }, { userId: "user-1" }] };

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

const acceptedRow = (previousState: unknown) => ({
  id: "rec-1",
  status: "ACCEPTED",
  proposedAction: RECOMMENDATION.proposedAction,
  previousState,
});

beforeEach(() => {
  recommendationFindUnique.mockReset().mockResolvedValue(null);
  recommendationFindFirst.mockReset().mockResolvedValue(null);
  recommendationCreate.mockReset().mockResolvedValue({ id: "rec-1" });
  recommendationUpdate.mockReset().mockResolvedValue({});
  recommendationUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  budgetUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  budgetCreate.mockReset().mockResolvedValue({ id: "budget-new" });
  budgetDeleteMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("applyBudgetRecommendationDecision", () => {
  it("accepts into an existing envelope and saves the snapshot undo needs", async () => {
    const recommendation: BudgetRecommendation = {
      ...RECOMMENDATION,
      currentBudget: { id: "budget-1", amount: new Decimal("120"), userId: "user-a" },
    };

    const result = await applyBudgetRecommendationDecision(VIEWER, { recommendation });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: "ws-1",
          kind: "BUDGET_ENVELOPE",
          subjectKey: "cat-1|EUR",
          periodKey: "2026-11",
          status: "ACCEPTED",
          confidence: "LOW",
          proposedAction: RECOMMENDATION.proposedAction,
        }),
      }),
    );
    expect(budgetUpdateMany).toHaveBeenCalledWith({
      where: { id: "budget-1", workspaceId: "ws-1", ...WRITABLE },
      data: { amount: "100.00" },
    });
    expect(recommendationUpdate).toHaveBeenCalledWith({
      where: { id: "rec-1" },
      data: {
        previousState: { budgetId: "budget-1", previousAmount: "120.00" },
      },
    });
  });

  it("creates a shared envelope when none exists and snapshots its id", async () => {
    const result = await applyBudgetRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(budgetUpdateMany).not.toHaveBeenCalled();
    expect(budgetCreate).toHaveBeenCalledWith({
      data: {
        workspaceId: "ws-1",
        userId: "user-1",
        scope: "SHARED",
        categoryId: "cat-1",
        year: 2026,
        month: 11,
        currency: "EUR",
        amount: "100.00",
      },
      select: { id: true },
    });
    expect(recommendationUpdate).toHaveBeenCalledWith({
      where: { id: "rec-1" },
      data: { previousState: { createdBudgetId: "budget-new" } },
    });
  });

  it("refuses a second acceptance without touching any budget", async () => {
    recommendationFindUnique.mockResolvedValue({ id: "rec-1", status: "ACCEPTED" });

    const result = await applyBudgetRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "already" });
    expect(recommendationCreate).not.toHaveBeenCalled();
    expect(budgetUpdateMany).not.toHaveBeenCalled();
    expect(budgetCreate).not.toHaveBeenCalled();
  });

  it("re-opens an undone decision when the member accepts again", async () => {
    recommendationFindUnique.mockResolvedValue({ id: "rec-1", status: "UNDONE" });

    const result = await applyBudgetRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result.status).toBe("ok");
    expect(recommendationCreate).not.toHaveBeenCalled();
    expect(recommendationUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "rec-1", workspaceId: "ws-1", status: { in: ["UNDONE", "SNOOZED"] } },
        data: expect.objectContaining({ status: "ACCEPTED", outcomeCode: null }),
      }),
    );
  });

  it("reports an envelope that is no longer writable", async () => {
    budgetUpdateMany.mockResolvedValue({ count: 0 });

    const result = await applyBudgetRecommendationDecision(VIEWER, {
      recommendation: {
        ...RECOMMENDATION,
        currentBudget: { id: "budget-1", amount: new Decimal("120"), userId: "user-a" },
      },
    });

    expect(result).toEqual({ status: "budget_not_writable" });
    expect(recommendationUpdate).not.toHaveBeenCalled();
  });
});

describe("dismiss and snooze", () => {
  it("records a dismissal without touching a budget", async () => {
    const result = await dismissBudgetRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "DISMISSED", snoozedUntil: null }),
      }),
    );
    expect(budgetUpdateMany).not.toHaveBeenCalled();
    expect(budgetCreate).not.toHaveBeenCalled();
  });

  it("stores the snooze deadline on the decision", async () => {
    const snoozedUntil = new Date("2026-12-15T10:00:00.000Z");

    const result = await snoozeBudgetRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
      snoozedUntil,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SNOOZED", snoozedUntil }),
      }),
    );
    expect(budgetUpdateMany).not.toHaveBeenCalled();
  });
});

describe("undoBudgetRecommendationDecision", () => {
  it("restores the previous envelope amount and re-opens the proposal", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ budgetId: "budget-1", previousAmount: "120.00" }),
    );

    const result = await undoBudgetRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "ok" });
    expect(budgetUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "budget-1",
        workspaceId: "ws-1",
        categoryId: "cat-1",
        year: 2026,
        month: 11,
        currency: "EUR",
        amount: "100.00",
        ...WRITABLE,
      },
      data: { amount: "120.00" },
    });
    expect(recommendationUpdateMany).toHaveBeenCalledWith({
      where: { id: "rec-1", workspaceId: "ws-1", status: "ACCEPTED" },
      data: { status: "UNDONE", undoneAt: expect.any(Date), userId: "user-1" },
    });
  });

  it("refuses undo when the envelope was edited since acceptance", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ budgetId: "budget-1", previousAmount: "120.00" }),
    );
    budgetUpdateMany.mockResolvedValue({ count: 0 });

    const result = await undoBudgetRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "changed" });
    expect(recommendationUpdateMany).not.toHaveBeenCalled();
  });

  it("deletes a created envelope only while it still matches the acceptance", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ createdBudgetId: "budget-new" }),
    );

    const result = await undoBudgetRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "ok" });
    expect(budgetDeleteMany).toHaveBeenCalledWith({
      where: {
        id: "budget-new",
        workspaceId: "ws-1",
        categoryId: "cat-1",
        year: 2026,
        month: 11,
        currency: "EUR",
        amount: "100.00",
        scope: "SHARED",
      },
    });
    expect(recommendationUpdateMany).toHaveBeenCalled();
  });

  it("refuses undo when a created envelope was changed or already gone", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ createdBudgetId: "budget-new" }),
    );
    budgetDeleteMany.mockResolvedValue({ count: 0 });

    const result = await undoBudgetRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "changed" });
    expect(recommendationUpdateMany).not.toHaveBeenCalled();
  });

  it("reports an unknown, foreign or non-accepted recommendation", async () => {
    expect(await undoBudgetRecommendationDecision(VIEWER, "missing")).toEqual({
      status: "not_found",
    });

    recommendationFindFirst.mockResolvedValue({
      id: "rec-1",
      status: "DISMISSED",
      proposedAction: RECOMMENDATION.proposedAction,
      previousState: null,
    });
    expect(await undoBudgetRecommendationDecision(VIEWER, "rec-1")).toEqual({
      status: "not_accepted",
    });
  });

  it("scopes the lookup to the workspace and the budget kind", async () => {
    await undoBudgetRecommendationDecision(VIEWER, "rec-1");

    expect(recommendationFindFirst).toHaveBeenCalledWith({
      where: { id: "rec-1", workspaceId: "ws-1", kind: "BUDGET_ENVELOPE" },
      select: { id: true, status: true, proposedAction: true, previousState: true },
    });
  });
});
