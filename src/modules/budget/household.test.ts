import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  buildHouseholdOverview,
  type HouseholdBudgetRow,
  type HouseholdContributionRow,
  type HouseholdGoalRow,
  type HouseholdTransactionRow,
} from "./household";

/**
 * The household overview (M8-03). What these tests pin down: only shared rows count,
 * a shared transaction on a private account stays out, currencies never mix, an empty
 * month has no totals, and each member's figures come from the rows they shared.
 */

const ALICE = { userId: "user-a", label: "Alice" };
const BOB = { userId: "user-b", label: "Bob" };

function transaction(
  overrides: Partial<HouseholdTransactionRow> = {},
): HouseholdTransactionRow {
  return {
    userId: "user-a",
    type: "EXPENSE",
    amount: new Decimal("-10"),
    currency: "EUR",
    scope: "SHARED",
    accountScope: "SHARED",
    ...overrides,
  };
}

function budget(overrides: Partial<HouseholdBudgetRow> = {}): HouseholdBudgetRow {
  return {
    categoryName: "Courses",
    categoryKind: "EXPENSE",
    currency: "EUR",
    amount: new Decimal("300"),
    scope: "SHARED",
    ...overrides,
  };
}

function goal(overrides: Partial<HouseholdGoalRow> = {}): HouseholdGoalRow {
  return {
    id: "goal-1",
    name: "Vacances",
    targetAmount: new Decimal("1000"),
    currency: "EUR",
    targetDate: new Date("2027-06-01T00:00:00.000Z"),
    status: "ACTIVE",
    currentAmount: null,
    accountId: null,
    accountShared: false,
    scope: "SHARED",
    ...overrides,
  };
}

function contribution(
  overrides: Partial<HouseholdContributionRow> = {},
): HouseholdContributionRow {
  return {
    userId: "user-a",
    goalId: "goal-1",
    amount: new Decimal("25"),
    goalScope: "SHARED",
    ...overrides,
  };
}

function build(
  input: Partial<Parameters<typeof buildHouseholdOverview>[0]> = {},
) {
  return buildHouseholdOverview({
    transactions: [],
    budgets: [],
    goals: [],
    contributions: [],
    accountBalances: new Map(),
    members: [ALICE, BOB],
    now: new Date("2026-11-15T12:00:00.000Z"),
    ...input,
  });
}

describe("buildHouseholdOverview", () => {
  it("counts shared transactions on shared accounts only", () => {
    const overview = build({
      transactions: [
        transaction({ amount: new Decimal("-10") }),
        transaction({ scope: "PRIVATE", amount: new Decimal("-100") }),
        transaction({ scope: "READ_ONLY", amount: new Decimal("-1000") }),
        transaction({ accountScope: "PRIVATE", amount: new Decimal("-10000") }),
        transaction({ accountScope: "READ_ONLY", amount: new Decimal("-100000") }),
      ],
      budgets: [
        budget(),
        budget({ scope: "PRIVATE", amount: new Decimal("999") }),
        budget({ scope: "READ_ONLY", amount: new Decimal("9999") }),
      ],
    });

    expect(overview.currencyTotals).toHaveLength(1);
    expect(overview.currencyTotals[0]).toMatchObject({
      currency: "EUR",
      transactionCount: 1,
    });
    expect(overview.currencyTotals[0].expenses.toString()).toBe("10");
    expect(overview.envelopes).toHaveLength(1);
    expect(overview.envelopes[0].amount.toString()).toBe("300");
  });

  it("keeps currencies apart and never converts them", () => {
    const overview = build({
      transactions: [
        transaction({ type: "INCOME", amount: new Decimal("100"), currency: "EUR" }),
        transaction({ type: "EXPENSE", amount: new Decimal("-10"), currency: "USD" }),
      ],
    });

    expect(overview.currencyTotals.map((totals) => totals.currency)).toEqual([
      "EUR",
      "USD",
    ]);
    expect(overview.currencyTotals[0].net.toString()).toBe("100");
    expect(overview.currencyTotals[1].expenses.toString()).toBe("10");
  });

  it("reports an empty month as no data, not as zero", () => {
    const overview = build();

    expect(overview.currencyTotals).toEqual([]);
    expect(overview.envelopes).toEqual([]);
    expect(overview.goals).toEqual([]);
    expect(overview.hasSharedTransactions).toBe(false);
    expect(overview.hasSharedBudgets).toBe(false);
    expect(overview.hasSharedGoals).toBe(false);
    expect(overview.members).toEqual([
      { userId: "user-a", label: "Alice", hasSharedData: false, byCurrency: [] },
      { userId: "user-b", label: "Bob", hasSharedData: false, byCurrency: [] },
    ]);
  });

  it("counts transfers by their sign and reports their volume separately", () => {
    const overview = build({
      transactions: [
        transaction({ type: "TRANSFER", amount: new Decimal("-20") }),
        transaction({ type: "TRANSFER", amount: new Decimal("20") }),
      ],
    });

    expect(overview.currencyTotals[0].income.toString()).toBe("20");
    expect(overview.currencyTotals[0].expenses.toString()).toBe("20");
    expect(overview.currencyTotals[0].transfers.toString()).toBe("40");
    expect(overview.currencyTotals[0].net.toString()).toBe("0");
  });

  it("attributes shared rows and goal contributions to their member", () => {
    const overview = build({
      transactions: [
        transaction({
          userId: "user-a",
          type: "INCOME",
          amount: new Decimal("100"),
        }),
        transaction({
          userId: "user-b",
          type: "EXPENSE",
          amount: new Decimal("-10"),
        }),
      ],
      goals: [goal()],
      contributions: [contribution({ userId: "user-b", amount: new Decimal("30") })],
    });

    expect(overview.members).toEqual([
      {
        userId: "user-a",
        label: "Alice",
        hasSharedData: true,
        byCurrency: [
          {
            currency: "EUR",
            income: new Decimal("100"),
            expenses: new Decimal("0"),
            goalContributions: new Decimal("0"),
          },
        ],
      },
      {
        userId: "user-b",
        label: "Bob",
        hasSharedData: true,
        byCurrency: [
          {
            currency: "EUR",
            income: new Decimal("0"),
            expenses: new Decimal("10"),
            goalContributions: new Decimal("30"),
          },
        ],
      },
    ]);
  });

  it("keeps a former member's shared rows in the totals, labelled", () => {
    const overview = build({
      transactions: [transaction({ userId: "user-gone" })],
    });

    expect(overview.members.at(-1)).toMatchObject({
      userId: "user-gone",
      label: "Ancien membre",
      hasSharedData: true,
    });
  });

  it("ignores contributions to goals that are not shared", () => {
    const overview = build({
      goals: [goal({ id: "goal-shared" }), goal({ id: "goal-private", scope: "PRIVATE" })],
      contributions: [
        contribution({ goalId: "goal-shared", amount: new Decimal("10") }),
        contribution({ goalId: "goal-private", amount: new Decimal("999") }),
        contribution({
          goalId: "goal-shared",
          goalScope: "PRIVATE",
          amount: new Decimal("888"),
        }),
      ],
    });

    expect(overview.goals).toHaveLength(1);
    expect(overview.members[0].byCurrency[0].goalContributions.toString()).toBe("10");
  });

  it("shows goal progress from shared data only", () => {
    const balances = new Map([["account-shared", new Decimal("400")]]);
    const overview = build({
      accountBalances: balances,
      goals: [
        goal({
          id: "goal-account",
          accountId: "account-shared",
          accountShared: true,
          targetAmount: new Decimal("1000"),
        }),
        goal({
          id: "goal-private-account",
          accountId: "account-private",
          accountShared: false,
        }),
        goal({
          id: "goal-manual",
          currentAmount: new Decimal("20"),
        }),
      ],
      contributions: [contribution({ goalId: "goal-manual", amount: new Decimal("10") })],
    });

    const accountGoal = overview.goals.find((entry) => entry.id === "goal-account");
    expect(accountGoal?.progress.kind).toBe("KNOWN");
    if (accountGoal?.progress.kind === "KNOWN") {
      expect(accountGoal.progress.current.toString()).toBe("400");
    }

    const privateAccountGoal = overview.goals.find(
      (entry) => entry.id === "goal-private-account",
    );
    expect(privateAccountGoal?.progress.kind).toBe("UNKNOWN");
    if (privateAccountGoal?.progress.kind === "UNKNOWN") {
      expect(privateAccountGoal.progress.reason).toContain("Compte lié non partagé");
    }

    const manualGoal = overview.goals.find((entry) => entry.id === "goal-manual");
    expect(manualGoal?.progress.kind).toBe("KNOWN");
    if (manualGoal?.progress.kind === "KNOWN") {
      expect(manualGoal.progress.current.toString()).toBe("30");
    }
  });

  it("reports a shared account with nothing recorded as unknown, not zero", () => {
    const overview = build({
      goals: [
        goal({
          accountId: "account-empty",
          accountShared: true,
        }),
      ],
    });

    expect(overview.goals[0].progress.kind).toBe("UNKNOWN");
  });
});
