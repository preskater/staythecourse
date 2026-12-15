import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildAiSpendRecommendations, type AiSpendRecommendation } from "./recommendations";

/**
 * AI spend threshold decisions at the persistence boundary (M17-02): accept, dismiss,
 * snooze and strict undo against `AiBudget`, plus audit-safe row fields. Fictitious
 * data only.
 */
const recommendationFindUnique = vi.fn();
const recommendationFindFirst = vi.fn();
const recommendationCreate = vi.fn();
const recommendationUpdate = vi.fn();
const recommendationUpdateMany = vi.fn();
const aiBudgetUpdateMany = vi.fn();
const aiBudgetCreate = vi.fn();
const aiBudgetDeleteMany = vi.fn();

const prisma = {
  recommendation: {
    findUnique: (...args: unknown[]) => recommendationFindUnique(...args),
    findFirst: (...args: unknown[]) => recommendationFindFirst(...args),
    create: (...args: unknown[]) => recommendationCreate(...args),
    update: (...args: unknown[]) => recommendationUpdate(...args),
    updateMany: (...args: unknown[]) => recommendationUpdateMany(...args),
  },
  aiBudget: {
    updateMany: (...args: unknown[]) => aiBudgetUpdateMany(...args),
    create: (...args: unknown[]) => aiBudgetCreate(...args),
    deleteMany: (...args: unknown[]) => aiBudgetDeleteMany(...args),
  },
  $transaction: (callback: (tx: unknown) => unknown) => callback(prisma),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  applyAiSpendRecommendationDecision,
  dismissAiSpendRecommendationDecision,
  snoozeAiSpendRecommendationDecision,
  undoAiSpendRecommendationDecision,
} = await import("./repository");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };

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
  aiBudgetUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  aiBudgetCreate.mockReset().mockResolvedValue({ id: "ai-budget-new" });
  aiBudgetDeleteMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("applyAiSpendRecommendationDecision", () => {
  it("accepts onto an existing cap and snapshots the previous amount", async () => {
    const recommendation: AiSpendRecommendation = {
      ...RECOMMENDATION,
      currentBudget: { id: "ai-budget-1", amount: new Decimal("150") },
    };

    const result = await applyAiSpendRecommendationDecision(VIEWER, { recommendation });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: "ws-1",
          kind: "AI_SPEND_THRESHOLD",
          subjectKey: "workspace||EUR",
          periodKey: "2026-11",
          status: "ACCEPTED",
          confidence: "LOW",
          proposedAction: RECOMMENDATION.proposedAction,
        }),
      }),
    );
    expect(aiBudgetUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "ai-budget-1",
        workspaceId: "ws-1",
        dimension: "workspace",
        dimensionValue: "",
        currency: "EUR",
      },
      data: { amount: "100.00" },
    });
    expect(recommendationUpdate).toHaveBeenCalledWith({
      where: { id: "rec-1" },
      data: { previousState: { budgetId: "ai-budget-1", previousAmount: "150.00" } },
    });
  });

  it("creates a workspace cap when none exists", async () => {
    const result = await applyAiSpendRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(aiBudgetUpdateMany).not.toHaveBeenCalled();
    expect(aiBudgetCreate).toHaveBeenCalledWith({
      data: {
        workspaceId: "ws-1",
        dimension: "workspace",
        dimensionValue: "",
        currency: "EUR",
        amount: "100.00",
      },
      select: { id: true },
    });
    expect(recommendationUpdate).toHaveBeenCalledWith({
      where: { id: "rec-1" },
      data: { previousState: { createdBudgetId: "ai-budget-new" } },
    });
  });

  it("refuses a second acceptance without touching any cap", async () => {
    recommendationFindUnique.mockResolvedValue({ id: "rec-1", status: "ACCEPTED" });

    const result = await applyAiSpendRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "already" });
    expect(aiBudgetUpdateMany).not.toHaveBeenCalled();
    expect(aiBudgetCreate).not.toHaveBeenCalled();
  });

  it("reports a cap that disappeared before the write", async () => {
    aiBudgetUpdateMany.mockResolvedValue({ count: 0 });

    const result = await applyAiSpendRecommendationDecision(VIEWER, {
      recommendation: {
        ...RECOMMENDATION,
        currentBudget: { id: "ai-budget-1", amount: new Decimal("150") },
      },
    });

    expect(result).toEqual({ status: "budget_not_writable" });
    expect(recommendationUpdate).not.toHaveBeenCalled();
  });
});

describe("dismiss and snooze", () => {
  it("records a dismissal without touching a cap", async () => {
    const result = await dismissAiSpendRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "DISMISSED", snoozedUntil: null }),
      }),
    );
    expect(aiBudgetUpdateMany).not.toHaveBeenCalled();
    expect(aiBudgetCreate).not.toHaveBeenCalled();
  });

  it("stores the snooze deadline", async () => {
    const snoozedUntil = new Date("2026-12-15T10:00:00.000Z");
    const result = await snoozeAiSpendRecommendationDecision(VIEWER, {
      recommendation: RECOMMENDATION,
      snoozedUntil,
    });

    expect(result).toEqual({ status: "ok", recommendationId: "rec-1" });
    expect(recommendationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SNOOZED", snoozedUntil }),
      }),
    );
  });
});

describe("undoAiSpendRecommendationDecision", () => {
  it("restores the previous cap and re-opens the proposal", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ budgetId: "ai-budget-1", previousAmount: "150.00" }),
    );

    const result = await undoAiSpendRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "ok" });
    expect(aiBudgetUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "ai-budget-1",
        workspaceId: "ws-1",
        dimension: "workspace",
        dimensionValue: "",
        currency: "EUR",
        amount: "100.00",
      },
      data: { amount: "150.00" },
    });
    expect(recommendationUpdateMany).toHaveBeenCalledWith({
      where: { id: "rec-1", workspaceId: "ws-1", status: "ACCEPTED" },
      data: { status: "UNDONE", undoneAt: expect.any(Date), userId: "user-1" },
    });
  });

  it("refuses undo when the cap was edited since acceptance", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ budgetId: "ai-budget-1", previousAmount: "150.00" }),
    );
    aiBudgetUpdateMany.mockResolvedValue({ count: 0 });

    const result = await undoAiSpendRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "changed" });
    expect(recommendationUpdateMany).not.toHaveBeenCalled();
  });

  it("deletes a created cap only while it still matches the acceptance", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ createdBudgetId: "ai-budget-new" }),
    );

    const result = await undoAiSpendRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "ok" });
    expect(aiBudgetDeleteMany).toHaveBeenCalledWith({
      where: {
        id: "ai-budget-new",
        workspaceId: "ws-1",
        dimension: "workspace",
        dimensionValue: "",
        currency: "EUR",
        amount: "100.00",
      },
    });
  });

  it("refuses undo when a created cap changed or disappeared", async () => {
    recommendationFindFirst.mockResolvedValue(
      acceptedRow({ createdBudgetId: "ai-budget-new" }),
    );
    aiBudgetDeleteMany.mockResolvedValue({ count: 0 });

    const result = await undoAiSpendRecommendationDecision(VIEWER, "rec-1");

    expect(result).toEqual({ status: "changed" });
    expect(recommendationUpdateMany).not.toHaveBeenCalled();
  });

  it("reports an unknown or non-accepted recommendation", async () => {
    expect(await undoAiSpendRecommendationDecision(VIEWER, "missing")).toEqual({
      status: "not_found",
    });

    recommendationFindFirst.mockResolvedValue({
      id: "rec-1",
      status: "DISMISSED",
      proposedAction: RECOMMENDATION.proposedAction,
      previousState: null,
    });
    expect(await undoAiSpendRecommendationDecision(VIEWER, "rec-1")).toEqual({
      status: "not_accepted",
    });
  });

  it("scopes the lookup to the workspace and the AI kind", async () => {
    await undoAiSpendRecommendationDecision(VIEWER, "rec-1");

    expect(recommendationFindFirst).toHaveBeenCalledWith({
      where: { id: "rec-1", workspaceId: "ws-1", kind: "AI_SPEND_THRESHOLD" },
      select: { id: true, status: true, proposedAction: true, previousState: true },
    });
  });
});
