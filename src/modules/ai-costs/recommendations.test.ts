import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  AI_RECOMMENDATION_KIND,
  buildAiSpendRecommendations,
  evaluateAiSpendOutcome,
  parseAiSpendAction,
  parseAiSpendEvidence,
  parseAiSpendOutcomeEvidence,
  parseAiSpendPreviousState,
  type AiSpendHistoryRow,
} from "./recommendations";
import type { AiBudget } from "./budgets";
import type { AiSubscription } from "./subscriptions";

/**
 * AI spend threshold recommendations (M17-02): deterministic cap proposals from metered
 * history and scheduled subscriptions. Fictitious data only.
 */

const TARGET = { year: 2026, month: 11 };
const SAMPLE_MONTHS = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"];

function row(
  monthKey: string,
  amount: string,
  overrides: Partial<AiSpendHistoryRow> = {},
): AiSpendHistoryRow {
  return {
    periodStart: new Date(`${monthKey}-01T00:00:00.000Z`),
    amount: new Decimal(amount),
    currency: "EUR",
    sourceProvider: "openai",
    projectId: null,
    clientId: null,
    developerId: null,
    agentId: null,
    tags: [],
    ...overrides,
  };
}

function subscription(
  overrides: Partial<Pick<AiSubscription, "provider" | "ownerId" | "currency" | "seats" | "seatPrice" | "frequency" | "startDate" | "cancelledOn">> = {},
): Pick<AiSubscription, "provider" | "ownerId" | "currency" | "seats" | "seatPrice" | "frequency" | "startDate" | "cancelledOn"> {
  return {
    provider: "openai",
    ownerId: "dev-1",
    currency: "EUR",
    seats: 2,
    seatPrice: new Decimal("10"),
    frequency: "MONTHLY",
    startDate: new Date("2026-01-01T00:00:00.000Z"),
    cancelledOn: null,
    ...overrides,
  };
}

function budget(overrides: Partial<AiBudget> = {}): AiBudget {
  return {
    id: "budget-1",
    dimension: "workspace",
    dimensionValue: "",
    amount: new Decimal("150"),
    currency: "EUR",
    ...overrides,
  };
}

function build(
  history: AiSpendHistoryRow[],
  extra: Partial<Parameters<typeof buildAiSpendRecommendations>[0]> = {},
) {
  return buildAiSpendRecommendations({
    target: TARGET,
    history,
    budgets: [],
    subscriptions: [],
    ...extra,
  });
}

describe("buildAiSpendRecommendations", () => {
  it("builds a workspace cap from metered history plus scheduled subscriptions", () => {
    const result = build(
      SAMPLE_MONTHS.map((month) => row(month, "100")),
      { subscriptions: [subscription()] },
    );

    expect(result.recommendations).toHaveLength(1);
    const [entry] = result.recommendations;
    expect(entry.kind).toBe(AI_RECOMMENDATION_KIND);
    expect(entry.subjectKey).toBe("workspace||EUR");
    expect(entry.periodKey).toBe("2026-11");
    expect(entry.proposedAmount.toFixed(2)).toBe("120.00");
    expect(entry.confidence).toBe("HIGH");
    expect(entry.proposedAction).toEqual({
      type: "AI_SPEND_THRESHOLD",
      dimension: "workspace",
      dimensionValue: "",
      currency: "EUR",
      year: 2026,
      month: 11,
      amount: "120.00",
    });
    expect(entry.evidence).toMatchObject({
      windowMonths: 24,
      windowFrom: "2024-11",
      windowTo: "2026-10",
      sampleMonths: SAMPLE_MONTHS,
      baseline: "100.00",
      scheduledRecurring: "20.00",
      recurringCount: 1,
      recurringAttribution: "workspace",
      currentBudget: null,
    });
  });

  it("resists a single spiky metered month with the upper median", () => {
    const result = build(
      [
        row("2026-05", "100"),
        row("2026-06", "100"),
        row("2026-07", "100"),
        row("2026-08", "100"),
        row("2026-09", "100"),
        row("2026-10", "1000"),
      ],
      { subscriptions: [subscription()] },
    );

    const [entry] = result.recommendations;
    expect(entry.evidence.upperMedian).toBe("100.00");
    expect(entry.proposedAmount.toFixed(2)).toBe("120.00");
  });

  it("excludes subscription-tagged entries from metered history to avoid double counting", () => {
    const history = SAMPLE_MONTHS.flatMap((month) => [
      row(month, "100"),
      row(month, "20", { tags: ["subscription"] }),
    ]);
    const result = build(history, { subscriptions: [subscription()] });

    const [entry] = result.recommendations;
    expect(entry.evidence.meteredTotals).toEqual(Array(6).fill("100.00"));
    expect(entry.proposedAmount.toFixed(2)).toBe("120.00");
  });

  it("uses recurring subscriptions when a scope has only subscription history", () => {
    const result = build(
      SAMPLE_MONTHS.slice(0, 3).map((month) =>
        row(month, "20", { tags: ["subscription"] }),
      ),
      { subscriptions: [subscription()] },
    );

    const [entry] = result.recommendations;
    expect(entry.evidence.meteredTotals).toEqual(["0.00", "0.00", "0.00"]);
    expect(entry.proposedAmount.toFixed(2)).toBe("20.00");
  });

  it("applies the seasonal target-month upper median when two years and enough samples exist", () => {
    const history: AiSpendHistoryRow[] = [];
    for (let month = 1; month <= 12; month += 1) {
      history.push(row(`2025-${String(month).padStart(2, "0")}`, month === 11 ? "300" : "100"));
    }
    history.push(row("2024-11", "300"));

    const result = build(history, { subscriptions: [subscription()] });
    const [entry] = result.recommendations;

    expect(entry.evidence.seasonal).toMatchObject({
      applied: true,
      status: "applied",
      sameMonthMedian: "300.00",
    });
    expect(entry.evidence.baseline).toBe("300.00");
    expect(entry.proposedAmount.toFixed(2)).toBe("320.00");
  });

  it("emits nothing for a sparse scope and counts it as insufficient", () => {
    const result = build([row("2026-09", "100"), row("2026-10", "100")], {
      subscriptions: [subscription()],
    });

    expect(result.recommendations).toEqual([]);
    expect(result.insufficientScopes).toBe(1);
  });

  it("skips a cap already equal to the proposal and adjusts a different current cap", () => {
    const history = SAMPLE_MONTHS.map((month) => row(month, "100"));

    const equal = build(history, {
      subscriptions: [subscription()],
      budgets: [budget({ amount: new Decimal("120.00") })],
    });
    expect(equal.recommendations).toEqual([]);

    const adjust = build(history, {
      subscriptions: [subscription()],
      budgets: [budget({ amount: new Decimal("150") })],
    });
    expect(adjust.recommendations).toHaveLength(1);
    expect(adjust.recommendations[0].currentBudget).toEqual({
      id: "budget-1",
      amount: new Decimal("150"),
    });
    expect(adjust.recommendations[0].evidence.currentBudget).toBe("150.00");
  });

  it("adjusts existing scoped budgets with their own dimension and recurring attribution", () => {
    const history = SAMPLE_MONTHS.flatMap((month) => [
      row(month, "100"),
      row(month, "50", { sourceProvider: "anthropic", developerId: "dev-1" }),
    ]);
    const result = build(history, {
      budgets: [
        budget({
          id: "budget-provider",
          dimension: "provider",
          dimensionValue: "openai",
          amount: new Decimal("10"),
        }),
        budget({
          id: "budget-dev",
          dimension: "developer",
          dimensionValue: "dev-1",
          amount: new Decimal("10"),
        }),
      ],
      subscriptions: [subscription()],
    });

    const provider = result.recommendations.find(
      (entry) => entry.scope.dimension === "provider",
    )!;
    expect(provider.evidence.recurringAttribution).toBe("unattributed");
    expect(provider.evidence.scheduledRecurring).toBe("0.00");
    expect(provider.proposedAmount.toFixed(2)).toBe("100.00");

    const developer = result.recommendations.find(
      (entry) => entry.scope.dimension === "developer",
    )!;
    expect(developer.evidence.recurringAttribution).toBe("owner");
    expect(developer.evidence.scheduledRecurring).toBe("20.00");
    expect(developer.proposedAmount.toFixed(2)).toBe("70.00");
  });

  it("keeps currencies apart and never converts them", () => {
    const result = build([
      ...SAMPLE_MONTHS.map((month) => row(month, "100")),
      ...SAMPLE_MONTHS.map((month) => row(month, "50", { currency: "USD" })),
    ]);

    expect(
      result.recommendations.map((entry) => [
        entry.scope.currency,
        entry.proposedAmount.toFixed(2),
      ]),
    ).toEqual([
      ["EUR", "100.00"],
      ["USD", "50.00"],
    ]);
  });

  it("respects subscription cancellation and ignores other currencies", () => {
    const history = SAMPLE_MONTHS.map((month) => row(month, "100"));
    const result = build(history, {
      subscriptions: [
        subscription({ cancelledOn: new Date("2026-10-01T00:00:00.000Z") }),
        subscription({ currency: "USD" }),
      ],
    });

    const [entry] = result.recommendations;
    expect(entry.evidence.scheduledRecurring).toBe("0.00");
    expect(entry.proposedAmount.toFixed(2)).toBe("100.00");
  });
});

describe("AI spend outcome and payload parsing", () => {
  it("compares actual spend with the cap", () => {
    const scope = {
      dimension: "workspace" as const,
      dimensionValue: "",
      currency: "EUR" as const,
    };

    expect(
      evaluateAiSpendOutcome({
        scope,
        total: new Decimal("100.00"),
        cap: new Decimal("120.00"),
      }),
    ).toEqual({
      code: "WITHIN_CAP",
      evidence: {
        dimension: "workspace",
        dimensionValue: "",
        currency: "EUR",
        total: "100.00",
        cap: "120.00",
        difference: "-20.00",
      },
    });

    expect(
      evaluateAiSpendOutcome({
        scope,
        total: new Decimal("150.00"),
        cap: new Decimal("120.00"),
      }).code,
    ).toBe("EXCEEDED");
  });

  it("validates stored action, previous state, evidence and outcome payloads", () => {
    const action = parseAiSpendAction({
      type: "AI_SPEND_THRESHOLD",
      dimension: "workspace",
      dimensionValue: "",
      currency: "EUR",
      year: 2026,
      month: 11,
      amount: "120.00",
    });
    expect(action?.amount).toBe("120.00");
    expect(parseAiSpendAction({ ...action, dimension: "unknown" })).toBeNull();
    expect(parseAiSpendAction({ ...action, amount: "120" })).toBeNull();

    expect(parseAiSpendPreviousState({ createdBudgetId: "budget-1" })).toEqual({
      createdBudgetId: "budget-1",
    });
    expect(
      parseAiSpendPreviousState({ budgetId: "budget-1", previousAmount: "150.00" }),
    ).toEqual({ budgetId: "budget-1", previousAmount: "150.00" });
    expect(parseAiSpendPreviousState({})).toBeNull();

    expect(parseAiSpendEvidence({})).toBeNull();
    expect(parseAiSpendOutcomeEvidence({ total: "1.00" })).toBeNull();
  });
});
