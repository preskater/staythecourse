import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  aggregateBudgetTotals,
  BUDGET_RECOMMENDATION_KIND,
  budgetRecommendationConfidence,
  buildBudgetRecommendations,
  evaluateBudgetOutcome,
  parseBudgetRecommendationAction,
  parseBudgetRecommendationEvidence,
  parseBudgetRecommendationPreviousState,
  RECOMMENDATION_FORMULA_VERSION,
  type RecommendationBudgetRow,
  type RecommendationHistoryRow,
} from "./recommendations";

/**
 * Explainable recommendations (M8-05). Synthetic histories pin the formula: the median
 * of the sample months resists a spiky month, currencies stay apart, the target month
 * and everything outside the window are excluded, and fewer than three samples produce
 * no proposal.
 */

const TARGET = { year: 2026, month: 11 }; // window: 2024-11 .. 2026-10
// Only six of the 24 window months hold rows in these fixtures: the statistics use the
// sample months, so seasonality (which needs target-month samples in two years) stays off.
const WINDOW_MONTHS = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"];

function transaction(
  monthKey: string,
  amount: string,
  overrides: Partial<RecommendationHistoryRow> = {},
): RecommendationHistoryRow {
  return {
    categoryId: "cat-1",
    categoryName: "Courses",
    categoryKind: "EXPENSE",
    type: "EXPENSE",
    amount: new Decimal(amount),
    currency: "EUR",
    operationDate: new Date(`${monthKey}-15T00:00:00.000Z`),
    ...overrides,
  };
}

function expense(
  monthKey: string,
  magnitude: string,
  overrides: Partial<RecommendationHistoryRow> = {},
): RecommendationHistoryRow {
  return transaction(monthKey, `-${magnitude}`, overrides);
}

function budget(overrides: Partial<RecommendationBudgetRow> = {}): RecommendationBudgetRow {
  return {
    id: "budget-1",
    userId: "user-a",
    categoryId: "cat-1",
    currency: "EUR",
    amount: new Decimal("120"),
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    ...overrides,
  };
}

function build(
  transactions: RecommendationHistoryRow[],
  extra: Partial<Parameters<typeof buildBudgetRecommendations>[0]> = {},
) {
  return buildBudgetRecommendations({
    target: TARGET,
    transactions,
    budgets: [],
    ...extra,
  });
}

describe("buildBudgetRecommendations", () => {
  it("proposes the median of a stable history, with the evidence", () => {
    const result = build(WINDOW_MONTHS.map((month) => expense(month, "100")));

    expect(result.recommendations).toHaveLength(1);
    const [entry] = result.recommendations;
    expect(entry.proposedAmount.toFixed(2)).toBe("100.00");
    expect(entry.currentBudget).toBeNull();
    expect(entry.evidence).toMatchObject({
      formulaVersion: RECOMMENDATION_FORMULA_VERSION,
      windowMonths: 24,
      windowFrom: "2024-11",
      windowTo: "2026-10",
      sampleMonths: WINDOW_MONTHS,
      median: "100.00",
      average: "100.00",
      min: "100.00",
      max: "100.00",
      trend: "stable",
      aboveBudgetMonths: null,
      baseline: "100.00",
      recurringTotal: "0.00",
      recurringCount: 0,
      recurringApplied: false,
      seasonal: {
        applied: false,
        targetMonth: "11",
        sameMonthSamples: [],
        sameMonthMedian: null,
        status: "insufficient-samples",
      },
    });
    expect(entry.evidence.monthlyTotals).toEqual(Array(6).fill("100.00"));
  });

  it("keeps the median under a spiky history, where the average would drift", () => {
    const result = build([
      expense("2026-05", "100"),
      expense("2026-06", "100"),
      expense("2026-07", "100"),
      expense("2026-08", "100"),
      expense("2026-09", "100"),
      expense("2026-10", "1000"),
    ]);

    const [entry] = result.recommendations;
    expect(entry.proposedAmount.toFixed(2)).toBe("100.00");
    expect(entry.evidence.average).toBe("250.00");
    expect(entry.evidence.max).toBe("1000.00");
  });

  it("reports a rising trend without letting it change the formula", () => {
    const result = build([
      expense("2026-05", "50"),
      expense("2026-06", "60"),
      expense("2026-07", "70"),
      expense("2026-08", "80"),
      expense("2026-09", "90"),
      expense("2026-10", "100"),
    ]);

    const [entry] = result.recommendations;
    // Median of 50..100 is (70 + 80) / 2.
    expect(entry.proposedAmount.toFixed(2)).toBe("75.00");
    expect(entry.evidence.trend).toBe("up");
    expect(entry.evidence.trendPercent).toBe("50.0");
  });

  it("refuses a weak guess when fewer than three months hold rows", () => {
    const result = build([expense("2026-09", "100"), expense("2026-10", "120")]);

    expect(result.recommendations).toEqual([]);
    expect(result.insufficientCategories).toBe(1);
    expect(result.window).toEqual({ from: "2024-11", to: "2026-10" });
  });

  it("excludes the target month and everything outside the window", () => {
    const result = build([
      expense("2024-10", "9999"),
      expense("2026-05", "100"),
      expense("2026-06", "100"),
      expense("2026-07", "100"),
      expense("2026-08", "9999"),
      expense("2026-09", "9999"),
      expense("2026-11", "9999"),
    ]);

    const [entry] = result.recommendations;
    expect(entry.evidence.sampleMonths).toEqual([
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
      "2026-09",
    ]);
    expect(entry.proposedAmount.toFixed(2)).toBe("100.00");
  });

  it("keeps currencies apart", () => {
    const result = build([
      expense("2026-05", "100"),
      expense("2026-06", "100"),
      expense("2026-07", "100"),
      expense("2026-05", "50", { currency: "USD" }),
      expense("2026-06", "50", { currency: "USD" }),
      expense("2026-07", "50", { currency: "USD" }),
    ]);

    expect(result.recommendations).toHaveLength(2);
    expect(
      result.recommendations.map((entry) => [
        entry.currency,
        entry.proposedAmount.toFixed(2),
      ]),
    ).toEqual([
      ["EUR", "100.00"],
      ["USD", "50.00"],
    ]);
  });

  it("compares the proposal with the current envelope and counts the months above it", () => {
    const result = build(
      [
        expense("2026-05", "80"),
        expense("2026-06", "100"),
        expense("2026-07", "120"),
        expense("2026-08", "140"),
        expense("2026-09", "160"),
        expense("2026-10", "180"),
      ],
      { budgets: [budget()] },
    );

    const [entry] = result.recommendations;
    expect(entry.currentBudget).toMatchObject({ id: "budget-1" });
    expect(entry.evidence.currentBudget).toBe("120.00");
    expect(entry.evidence.aboveBudgetMonths).toBe(3);
  });

  it("shows nothing when the envelope already equals the proposal", () => {
    const result = build(
      WINDOW_MONTHS.map((month) => expense(month, "100")),
      { budgets: [budget({ amount: new Decimal("100") })] },
    );

    expect(result.recommendations).toEqual([]);
  });

  it("suppresses a recommendation whose decision is already recorded", () => {
    const result = build(WINDOW_MONTHS.map((month) => expense(month, "100")), {
      decidedKeys: new Set(["cat-1|EUR"]),
    });

    expect(result.recommendations).toEqual([]);
  });

  it("treats a refund-heavy month as a reduction, and skips a non-positive median", () => {
    const result = build([
      expense("2026-05", "100"),
      transaction("2026-06", "80"), // refunds outweigh the month's spending
      transaction("2026-07", "80"),
    ]);

    expect(result.recommendations).toEqual([]);
  });

  it("recommends from received income for an income category", () => {
    const result = build(
      WINDOW_MONTHS.map((month) =>
        transaction(month, "1000", {
          categoryId: "cat-income",
          categoryName: "Salaire",
          categoryKind: "INCOME",
          type: "INCOME",
        }),
      ),
    );

    const [entry] = result.recommendations;
    expect(entry.categoryKind).toBe("INCOME");
    expect(entry.proposedAmount.toFixed(2)).toBe("1000.00");
  });
});

describe("recommendation framework contract (M17-01)", () => {
  it("carries generic identity, confidence and the exact action to apply", () => {
    const result = build(WINDOW_MONTHS.map((month) => expense(month, "100")));
    const [entry] = result.recommendations;

    expect(entry.kind).toBe(BUDGET_RECOMMENDATION_KIND);
    expect(entry.subjectKey).toBe("cat-1|EUR");
    expect(entry.periodKey).toBe("2026-11");
    expect(entry.formulaVersion).toBe(RECOMMENDATION_FORMULA_VERSION);
    expect(entry.confidence).toBe("HIGH");
    expect(entry.proposedAction).toEqual({
      type: "BUDGET_ENVELOPE",
      categoryId: "cat-1",
      categoryName: "Courses",
      categoryKind: "EXPENSE",
      currency: "EUR",
      year: 2026,
      month: 11,
      amount: "100.00",
    });
  });

  it("derives confidence from the number of sample months", () => {
    expect(budgetRecommendationConfidence(3)).toBe("LOW");
    expect(budgetRecommendationConfidence(4)).toBe("MEDIUM");
    expect(budgetRecommendationConfidence(5)).toBe("MEDIUM");
    expect(budgetRecommendationConfidence(6)).toBe("HIGH");

    const threeSamples = build(WINDOW_MONTHS.slice(0, 3).map((month) => expense(month, "100")));
    expect(threeSamples.recommendations[0].confidence).toBe("LOW");
  });
});

describe("budget outcome evaluation (M17-01)", () => {
  it("compares expense spending with the accepted envelope", () => {
    const under = evaluateBudgetOutcome({
      categoryKind: "EXPENSE",
      total: new Decimal("90.00"),
      envelope: new Decimal("100.00"),
    });
    expect(under).toEqual({
      code: "WITHIN_ENVELOPE",
      evidence: {
        categoryKind: "EXPENSE",
        total: "90.00",
        envelope: "100.00",
        difference: "-10.00",
      },
    });

    const equal = evaluateBudgetOutcome({
      categoryKind: "EXPENSE",
      total: new Decimal("100"),
      envelope: new Decimal("100.00"),
    });
    expect(equal.code).toBe("WITHIN_ENVELOPE");

    const over = evaluateBudgetOutcome({
      categoryKind: "EXPENSE",
      total: new Decimal("120.00"),
      envelope: new Decimal("100.00"),
    });
    expect(over.code).toBe("EXCEEDED");
    expect(over.evidence.difference).toBe("20.00");
  });

  it("compares income received with the target envelope", () => {
    expect(
      evaluateBudgetOutcome({
        categoryKind: "INCOME",
        total: new Decimal("1000.00"),
        envelope: new Decimal("1000.00"),
      }).code,
    ).toBe("TARGET_MET");
    expect(
      evaluateBudgetOutcome({
        categoryKind: "INCOME",
        total: new Decimal("900.00"),
        envelope: new Decimal("1000.00"),
      }).code,
    ).toBe("BELOW_TARGET");
  });

  it("aggregates one month's totals per category and currency, ignoring transfers", () => {
    const totals = aggregateBudgetTotals([
      transaction("2026-11", "-100", { operationDate: new Date("2026-11-05T00:00:00.000Z") }),
      transaction("2026-11", "20", { operationDate: new Date("2026-11-06T00:00:00.000Z") }),
      transaction("2026-11", "-50", {
        currency: "USD",
        operationDate: new Date("2026-11-07T00:00:00.000Z"),
      }),
      transaction("2026-11", "-999", {
        type: "TRANSFER",
        operationDate: new Date("2026-11-08T00:00:00.000Z"),
      }),
    ]);

    expect(totals.get("cat-1|EUR")?.toFixed(2)).toBe("80.00");
    expect(totals.get("cat-1|USD")?.toFixed(2)).toBe("50.00");
  });

  it("validates stored action, previous state and evidence payloads", () => {
    const action = parseBudgetRecommendationAction({
      type: "BUDGET_ENVELOPE",
      categoryId: "cat-1",
      categoryName: "Courses",
      categoryKind: "EXPENSE",
      currency: "EUR",
      year: 2026,
      month: 11,
      amount: "100.00",
    });
    expect(action?.amount).toBe("100.00");
    expect(parseBudgetRecommendationAction({ ...action, amount: "100" })).toBeNull();
    expect(parseBudgetRecommendationAction(null)).toBeNull();

    expect(
      parseBudgetRecommendationPreviousState({ createdBudgetId: "budget-1" }),
    ).toEqual({ createdBudgetId: "budget-1" });
    expect(
      parseBudgetRecommendationPreviousState({
        budgetId: "budget-1",
        previousAmount: "120.00",
      }),
    ).toEqual({ budgetId: "budget-1", previousAmount: "120.00" });
    expect(
      parseBudgetRecommendationPreviousState({ budgetId: "budget-1", previousAmount: "120" }),
    ).toBeNull();

    expect(parseBudgetRecommendationEvidence({})).toBeNull();
  });
});

describe("budget recommendations formula v2 — seasonality and recurring floor (M17-02)", () => {
  it("uses the target month's median when two years of that month and enough samples exist", () => {
    const entries = [
      expense("2024-11", "200"),
      expense("2025-11", "200"),
      ...["2025-01", "2025-02", "2025-03", "2025-04", "2025-05", "2025-06", "2025-07", "2025-08", "2025-09", "2025-10"].map(
        (month) => expense(month, "100"),
      ),
    ];
    const result = build(entries);

    const [entry] = result.recommendations;
    expect(entry.proposedAmount.toFixed(2)).toBe("200.00");
    expect(entry.evidence.baseline).toBe("200.00");
    expect(entry.evidence.median).toBe("100.00");
    expect(entry.evidence.seasonal).toMatchObject({
      applied: true,
      status: "applied",
      sameMonthMedian: "200.00",
    });
    expect(entry.evidence.seasonal.sameMonthSamples).toEqual([
      { month: "2024-11", total: "200.00" },
      { month: "2025-11", total: "200.00" },
    ]);
  });

  it("raises the proposal to the recurring floor due in the target month", () => {
    const result = build(
      [
        expense("2026-05", "100"),
        expense("2026-06", "100"),
        expense("2026-07", "100"),
      ],
      {
        recurring: [
          {
            categoryId: "cat-1",
            type: "EXPENSE",
            amount: new Decimal("150"),
            currency: "EUR",
            frequency: "MONTHLY",
            startDate: new Date("2026-01-01T00:00:00.000Z"),
            endDate: null,
          },
        ],
      },
    );

    const [entry] = result.recommendations;
    expect(entry.proposedAmount.toFixed(2)).toBe("150.00");
    expect(entry.evidence).toMatchObject({
      baseline: "100.00",
      recurringTotal: "150.00",
      recurringCount: 1,
      recurringApplied: true,
    });
  });

  it("keeps the statistical baseline when the recurring floor is lower", () => {
    const result = build(
      [
        expense("2026-05", "100"),
        expense("2026-06", "100"),
        expense("2026-07", "100"),
      ],
      {
        recurring: [
          {
            categoryId: "cat-1",
            type: "EXPENSE",
            amount: new Decimal("50"),
            currency: "EUR",
            frequency: "MONTHLY",
            startDate: new Date("2026-01-01T00:00:00.000Z"),
            endDate: null,
          },
        ],
      },
    );

    const [entry] = result.recommendations;
    expect(entry.proposedAmount.toFixed(2)).toBe("100.00");
    expect(entry.evidence.recurringApplied).toBe(false);
    expect(entry.evidence.recurringCount).toBe(1);
  });

  it("ignores recurring entries that do not fall in the target month or match the envelope", () => {
    const result = build(
      [
        expense("2026-05", "100"),
        expense("2026-06", "100"),
        expense("2026-07", "100"),
      ],
      {
        recurring: [
          {
            categoryId: "cat-1",
            type: "EXPENSE",
            amount: new Decimal("999"),
            currency: "EUR",
            frequency: "YEARLY",
            startDate: new Date("2026-01-15T00:00:00.000Z"),
            endDate: null,
          },
          {
            categoryId: "cat-1",
            type: "EXPENSE",
            amount: new Decimal("999"),
            currency: "USD",
            frequency: "MONTHLY",
            startDate: new Date("2026-01-01T00:00:00.000Z"),
            endDate: null,
          },
          {
            categoryId: "cat-1",
            type: "INCOME",
            amount: new Decimal("999"),
            currency: "EUR",
            frequency: "MONTHLY",
            startDate: new Date("2026-01-01T00:00:00.000Z"),
            endDate: null,
          },
        ],
      },
    );

    const [entry] = result.recommendations;
    expect(entry.proposedAmount.toFixed(2)).toBe("100.00");
    expect(entry.evidence.recurringCount).toBe(0);
    expect(entry.evidence.recurringApplied).toBe(false);
  });
});
