import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecommendationDecisionRecord } from "@/modules/recommendations/domain";
import {
  buildBudgetRecommendations,
  type RecommendationHistoryRow,
} from "./recommendations";

/**
 * Reading recommendations (M17-01): decisions still in force hide a proposal, an
 * expired snooze re-opens it, and an accepted recommendation gets its outcome recorded
 * once the target month is closed — never on a truncated month read. Fictitious data.
 */
const historyMock = vi.fn();
const budgetsMock = vi.fn();
const recurringMock = vi.fn();
const decisionsMock = vi.fn();
const recordOutcomeMock = vi.fn();
const auditMock = vi.fn();

vi.mock("./repository", () => ({
  listRecommendationHistory: (...args: unknown[]) => historyMock(...args),
  listRecommendationBudgets: (...args: unknown[]) => budgetsMock(...args),
  listRecommendationRecurring: (...args: unknown[]) => recurringMock(...args),
}));
vi.mock("@/modules/recommendations/repository", () => ({
  listRecommendationDecisions: (...args: unknown[]) => decisionsMock(...args),
  recordRecommendationOutcome: (...args: unknown[]) => recordOutcomeMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));

const { readBudgetRecommendations } = await import("./recommendation-service");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };
const WINDOW_MONTHS = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"];

function expense(monthKey: string, amount: string): RecommendationHistoryRow {
  return {
    categoryId: "cat-1",
    categoryName: "Courses",
    categoryKind: "EXPENSE",
    type: "EXPENSE",
    amount: new Decimal(`-${amount}`),
    currency: "EUR",
    operationDate: new Date(`${monthKey}-15T00:00:00.000Z`),
  };
}

const WINDOW_ROWS = WINDOW_MONTHS.map((month) => expense(month, "100"));

const GENERATED = buildBudgetRecommendations({
  target: { year: 2026, month: 11 },
  transactions: WINDOW_ROWS,
  budgets: [],
}).recommendations[0];

function decision(
  overrides: Partial<RecommendationDecisionRecord> = {},
): RecommendationDecisionRecord {
  return {
    id: "rec-1",
    userId: "user-1",
    kind: "BUDGET_ENVELOPE",
    subjectKey: "cat-1|EUR",
    periodKey: "2026-11",
    formulaVersion: 1,
    confidence: "HIGH",
    evidence: GENERATED.evidence,
    proposedAction: GENERATED.proposedAction,
    previousState: { createdBudgetId: "budget-1" },
    status: "ACCEPTED",
    snoozedUntil: null,
    decidedAt: new Date("2026-11-10T10:00:00.000Z"),
    undoneAt: null,
    outcomeCode: null,
    outcomeEvidence: null,
    outcomeRecordedAt: null,
    ...overrides,
  };
}

/** First call is the six-month window; the second (when made) is the target month. */
function historyWithTargetMonth(
  target: { rows: RecommendationHistoryRow[]; truncated: boolean } | null,
) {
  historyMock.mockImplementation((_viewer: unknown, window: { from: Date }) => {
    if (window.from.toISOString().startsWith("2026-11-01")) {
      return Promise.resolve(target ?? { rows: [], truncated: false });
    }
    return Promise.resolve({ rows: WINDOW_ROWS, truncated: false });
  });
}

beforeEach(() => {
  historyMock.mockReset();
  historyWithTargetMonth(null);
  budgetsMock.mockReset().mockResolvedValue([]);
  recurringMock.mockReset().mockResolvedValue([]);
  decisionsMock.mockReset().mockResolvedValue([]);
  recordOutcomeMock.mockReset().mockResolvedValue(true);
  auditMock.mockReset().mockResolvedValue(undefined);
});

describe("readBudgetRecommendations lifecycle", () => {
  it("hides a snoozed proposal until its deadline and re-opens it afterwards", async () => {
    decisionsMock.mockResolvedValue([
      decision({ status: "SNOOZED", snoozedUntil: new Date("2026-11-22T10:00:00.000Z") }),
    ]);

    const before = await readBudgetRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-11-15T10:00:00.000Z"),
    );
    expect(before.set?.recommendations).toEqual([]);

    const after = await readBudgetRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-11-22T10:00:00.000Z"),
    );
    expect(after.set?.recommendations).toHaveLength(1);
    expect(after.set?.recommendations[0].proposedAmount.toFixed(2)).toBe("100.00");
  });

  it("re-opens an undone recommendation", async () => {
    decisionsMock.mockResolvedValue([decision({ status: "UNDONE" })]);

    const read = await readBudgetRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-12-15T10:00:00.000Z"),
    );

    expect(read.set?.recommendations).toHaveLength(1);
    expect(read.set?.accepted).toEqual([]);
    expect(recordOutcomeMock).not.toHaveBeenCalled();
  });
});

describe("accepted recommendations and outcomes", () => {
  it("records the closed month's outcome once and audits it", async () => {
    decisionsMock.mockResolvedValue([decision()]);
    historyWithTargetMonth({ rows: [expense("2026-11", "120")], truncated: false });

    const read = await readBudgetRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-12-15T10:00:00.000Z"),
    );

    expect(read.set?.recommendations).toEqual([]);
    expect(read.set?.accepted).toHaveLength(1);
    expect(read.set?.accepted[0]).toMatchObject({
      id: "rec-1",
      categoryName: "Courses",
      appliedAmount: "100.00",
      confidence: "HIGH",
      outcome: {
        code: "EXCEEDED",
        evidence: {
          categoryKind: "EXPENSE",
          total: "120.00",
          envelope: "100.00",
          difference: "20.00",
        },
      },
    });
    expect(recordOutcomeMock).toHaveBeenCalledWith(VIEWER, "rec-1", {
      code: "EXCEEDED",
      evidence: {
        categoryKind: "EXPENSE",
        total: "120.00",
        envelope: "100.00",
        difference: "20.00",
      },
    });
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: null,
      action: "recommendation.outcome",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "BUDGET_ENVELOPE", result: "EXCEEDED" },
    });
  });

  it("does not measure an outcome while the target month is still open", async () => {
    decisionsMock.mockResolvedValue([decision()]);

    const read = await readBudgetRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-11-15T10:00:00.000Z"),
    );

    expect(historyMock).toHaveBeenCalledTimes(1);
    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(read.set?.accepted[0].outcome).toBeNull();
  });

  it("leaves the outcome unrecorded on a truncated month read", async () => {
    decisionsMock.mockResolvedValue([decision()]);
    historyWithTargetMonth({ rows: [], truncated: true });

    const read = await readBudgetRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-12-15T10:00:00.000Z"),
    );

    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
    expect(read.set?.accepted[0].outcome).toBeNull();
  });

  it("returns a recorded outcome without measuring again", async () => {
    decisionsMock.mockResolvedValue([
      decision({
        outcomeCode: "WITHIN_ENVELOPE",
        outcomeEvidence: {
          categoryKind: "EXPENSE",
          total: "80.00",
          envelope: "100.00",
          difference: "-20.00",
        },
        outcomeRecordedAt: new Date("2026-12-02T08:00:00.000Z"),
      }),
    ]);

    const read = await readBudgetRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-12-15T10:00:00.000Z"),
    );

    expect(historyMock).toHaveBeenCalledTimes(1);
    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(read.set?.accepted[0].outcome).toEqual({
      code: "WITHIN_ENVELOPE",
      evidence: {
        categoryKind: "EXPENSE",
        total: "80.00",
        envelope: "100.00",
        difference: "-20.00",
      },
    });
  });
});
