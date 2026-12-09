import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Household reads (M8-03): every query must restrict itself to `SHARED` rows, and a
 * transaction only counts on a `SHARED` account. The fake client answers with rows, so
 * these tests pin down the filters the database receives.
 */
const transactionFindMany = vi.fn();
const transactionGroupBy = vi.fn();
const budgetFindMany = vi.fn();
const goalFindMany = vi.fn();
const goalContributionFindMany = vi.fn();

const prisma = {
  transaction: {
    findMany: (...args: unknown[]) => transactionFindMany(...args),
    groupBy: (...args: unknown[]) => transactionGroupBy(...args),
  },
  budget: { findMany: (...args: unknown[]) => budgetFindMany(...args) },
  goal: { findMany: (...args: unknown[]) => goalFindMany(...args) },
  goalContribution: {
    findMany: (...args: unknown[]) => goalContributionFindMany(...args),
  },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  listHouseholdAccountBalances,
  listHouseholdBudgets,
  listHouseholdGoalContributions,
  listHouseholdGoals,
  listHouseholdTransactions,
} = await import("./repository");

const VIEWER = { workspaceId: "ws-1", userId: "user-a" };
const FROM = new Date("2026-11-01T00:00:00.000Z");
const TO = new Date("2026-12-01T00:00:00.000Z");

beforeEach(() => {
  for (const mock of [
    transactionFindMany,
    transactionGroupBy,
    budgetFindMany,
    goalFindMany,
    goalContributionFindMany,
  ]) {
    mock.mockReset().mockResolvedValue([]);
  }
});

describe("household reads", () => {
  it("reads shared transactions on shared accounts only", async () => {
    transactionFindMany.mockResolvedValue([
      {
        userId: "user-b",
        type: "EXPENSE",
        amount: new Decimal("-12.50"),
        currency: "EUR",
        scope: "SHARED",
        account: { scope: "SHARED" },
      },
    ]);

    const result = await listHouseholdTransactions(VIEWER, { from: FROM, to: TO });

    expect(transactionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: "ws-1",
          scope: "SHARED",
          account: { scope: "SHARED" },
          operationDate: { gte: FROM, lt: TO },
        },
      }),
    );
    expect(result.truncated).toBe(false);
    expect(result.rows[0]).toMatchObject({
      userId: "user-b",
      type: "EXPENSE",
      currency: "EUR",
      scope: "SHARED",
      accountScope: "SHARED",
    });
    expect(result.rows[0].amount.toString()).toBe("-12.5");
  });

  it("reads shared budget envelopes of the month", async () => {
    budgetFindMany.mockResolvedValue([
      {
        amount: new Decimal("300"),
        currency: "EUR",
        scope: "SHARED",
        category: { name: "Courses", kind: "EXPENSE" },
      },
    ]);

    const rows = await listHouseholdBudgets(VIEWER, { year: 2026, month: 11 });

    expect(budgetFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: "ws-1",
          scope: "SHARED",
          year: 2026,
          month: 11,
        },
      }),
    );
    expect(rows[0]).toMatchObject({
      categoryName: "Courses",
      categoryKind: "EXPENSE",
    });
    expect(rows[0].amount.toString()).toBe("300");
  });

  it("reads shared goals and whether their account is shared", async () => {
    goalFindMany.mockResolvedValue([
      {
        id: "goal-1",
        name: "Vacances",
        targetAmount: new Decimal("1000"),
        currency: "EUR",
        targetDate: new Date("2027-06-01T00:00:00.000Z"),
        status: "ACTIVE",
        currentAmount: null,
        accountId: "acc-1",
        scope: "SHARED",
        account: { scope: "SHARED" },
      },
      {
        id: "goal-2",
        name: "Voiture",
        targetAmount: new Decimal("5000"),
        currency: "EUR",
        targetDate: new Date("2027-06-01T00:00:00.000Z"),
        status: "ACTIVE",
        currentAmount: new Decimal("100"),
        accountId: null,
        scope: "SHARED",
        account: null,
      },
    ]);

    const rows = await listHouseholdGoals(VIEWER);

    expect(goalFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: "ws-1", scope: "SHARED" },
      }),
    );
    expect(rows[0].accountShared).toBe(true);
    expect(rows[1].accountShared).toBe(false);
  });

  it("reads only contributions whose goal is shared", async () => {
    goalContributionFindMany.mockResolvedValue([
      {
        userId: "user-b",
        goalId: "goal-1",
        amount: new Decimal("25"),
        goal: { scope: "SHARED" },
      },
    ]);

    const result = await listHouseholdGoalContributions(VIEWER);

    expect(goalContributionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: "ws-1", goal: { scope: "SHARED" } },
      }),
    );
    expect(result.rows[0]).toMatchObject({
      userId: "user-b",
      goalId: "goal-1",
      goalScope: "SHARED",
    });
  });

  it("sums shared account balances over shared transactions only", async () => {
    transactionGroupBy.mockResolvedValue([
      { accountId: "acc-1", _sum: { amount: new Decimal("400") } },
    ]);

    const balances = await listHouseholdAccountBalances(VIEWER, ["acc-1", "acc-2"]);

    expect(transactionGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["accountId"],
        where: {
          workspaceId: "ws-1",
          accountId: { in: ["acc-1", "acc-2"] },
          scope: "SHARED",
          account: { scope: "SHARED" },
        },
      }),
    );
    expect(balances.get("acc-1")?.toString()).toBe("400");
    // An account absent from the answer has nothing recorded: unknown, not zero.
    expect(balances.has("acc-2")).toBe(false);
  });

  it("does not query balances when no goal links a shared account", async () => {
    const balances = await listHouseholdAccountBalances(VIEWER, []);

    expect(transactionGroupBy).not.toHaveBeenCalled();
    expect(balances.size).toBe(0);
  });
});
