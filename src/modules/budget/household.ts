import Decimal from "decimal.js";
import type { Currency } from "@/lib/money";
import type { RecordScope } from "@/modules/identity/scope";
import type { CategoryKind, TransactionType } from "./domain";
import { computeGoalProgress, type GoalProgress, type GoalStatus } from "./goals";
import { computeMonthlyTotals, type MonthlyTotals } from "./totals";

/**
 * Household overview (M8-03): what every member may see of the household's shared
 * money for one month.
 *
 * Definitions (documented because an undocumented indicator is not verifiable):
 *
 * - only rows whose scope is `SHARED` count; `PRIVATE` and `READ_ONLY` rows never do.
 *   The page therefore cannot show an amount the rest of the household cannot see;
 * - a transaction counts only when its account is shared too, so the overview never
 *   reveals an amount the operations ledger hides behind a private account;
 * - income, expenses, net and transfer volume follow `computeMonthlyTotals`; transfers
 *   count by their sign and their absolute volume is a subset, not an extra figure;
 * - goal progress follows `computeGoalProgress`, computed from shared rows only. A goal
 *   linked to an account that is not shared is reported as unknown, never as zero;
 * - currencies are never converted: every figure stays in its own currency;
 * - a member without a shared row has "no shared data", not a zero; an empty month has
 *   "no data", never a zero. `hasSharedTransactions` / `hasSharedBudgets` tell the page
 *   which empty state to render.
 */

/** One transaction as the household query returns it; the builder narrows it again. */
export type HouseholdTransactionRow = {
  userId: string | null;
  type: TransactionType;
  amount: Decimal;
  currency: Currency;
  scope: RecordScope;
  accountScope: RecordScope;
};

/** One budget row of the month, scoped by the builder. */
export type HouseholdBudgetRow = {
  categoryName: string;
  categoryKind: CategoryKind;
  currency: Currency;
  amount: Decimal;
  scope: RecordScope;
};

/** One goal as the household query returns it. */
export type HouseholdGoalRow = {
  id: string;
  name: string;
  targetAmount: Decimal;
  currency: Currency;
  targetDate: Date;
  status: GoalStatus;
  currentAmount: Decimal | null;
  accountId: string | null;
  /** `false` when the linked account exists but is not shared. */
  accountShared: boolean;
  scope: RecordScope;
};

/** One contribution to a shared goal, attributed to the member who made it. */
export type HouseholdContributionRow = {
  userId: string | null;
  goalId: string;
  amount: Decimal;
  goalScope: RecordScope;
};

/** A workspace member, as the identity module reads it. */
export type HouseholdMemberInput = {
  userId: string;
  label: string;
};

export type HouseholdMemberCurrency = {
  currency: Currency;
  /** Shared income, same definition as `computeMonthlyTotals`. */
  income: Decimal;
  /** Shared expenses, reported as a positive number. */
  expenses: Decimal;
  /** Contributions this member made to shared goals, in the goal's currency. */
  goalContributions: Decimal;
};

export type HouseholdMemberView = {
  /** `null` for rows whose creator is unknown (legacy rows the migration could not pair). */
  userId: string | null;
  label: string;
  /** `false` means "no shared data this month", which is not a zero. */
  hasSharedData: boolean;
  byCurrency: HouseholdMemberCurrency[];
};

export type HouseholdEnvelopeView = {
  categoryName: string;
  categoryKind: CategoryKind;
  currency: Currency;
  amount: Decimal;
};

export type HouseholdGoalView = {
  id: string;
  name: string;
  currency: Currency;
  status: GoalStatus;
  targetAmount: Decimal;
  progress: GoalProgress;
};

export type HouseholdOverview = {
  currencyTotals: MonthlyTotals[];
  envelopes: HouseholdEnvelopeView[];
  members: HouseholdMemberView[];
  goals: HouseholdGoalView[];
  hasSharedTransactions: boolean;
  hasSharedBudgets: boolean;
  hasSharedGoals: boolean;
};

const UNATTRIBUTED_LABEL = "Non attribué";
const FORMER_MEMBER_LABEL = "Ancien membre";

type MemberAccumulator = Map<
  Currency,
  { income: Decimal; expenses: Decimal; goalContributions: Decimal }
>;

function memberCurrency(
  accumulator: MemberAccumulator,
): HouseholdMemberCurrency[] {
  return [...accumulator.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, totals]) => ({ currency, ...totals }));
}

/**
 * Aggregates one household month from already-read rows.
 *
 * The repository queries already restrict to shared rows; the builder narrows again so
 * the rule is enforced in one testable place, whatever the caller passes.
 */
export function buildHouseholdOverview(input: {
  transactions: readonly HouseholdTransactionRow[];
  budgets: readonly HouseholdBudgetRow[];
  goals: readonly HouseholdGoalRow[];
  contributions: readonly HouseholdContributionRow[];
  /** Shared-only recorded balances, keyed by account. A missing account means unknown. */
  accountBalances: ReadonlyMap<string, Decimal>;
  members: readonly HouseholdMemberInput[];
  now?: Date;
}): HouseholdOverview {
  const transactions = input.transactions.filter(
    (transaction) => transaction.scope === "SHARED" && transaction.accountScope === "SHARED",
  );
  const budgets = input.budgets.filter((budget) => budget.scope === "SHARED");
  const goals = input.goals.filter((goal) => goal.scope === "SHARED");
  const goalIds = new Set(goals.map((goal) => goal.id));
  const contributions = input.contributions.filter(
    (contribution) =>
      contribution.goalScope === "SHARED" && goalIds.has(contribution.goalId),
  );

  const transactionsByCurrency = new Map<Currency, HouseholdTransactionRow[]>();
  for (const transaction of transactions) {
    const group = transactionsByCurrency.get(transaction.currency);
    if (group) {
      group.push(transaction);
    } else {
      transactionsByCurrency.set(transaction.currency, [transaction]);
    }
  }
  const currencyTotals = [...transactionsByCurrency.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, rows]) => computeMonthlyTotals(rows, { currency }));

  const envelopes: HouseholdEnvelopeView[] = budgets.map((budget) => ({
    categoryName: budget.categoryName,
    categoryKind: budget.categoryKind,
    currency: budget.currency,
    amount: budget.amount,
  }));

  /** Per-member, per-currency transaction totals, computed with the documented rules. */
  const transactionsByMember = new Map<
    string | null,
    Map<Currency, HouseholdTransactionRow[]>
  >();
  for (const transaction of transactions) {
    const byCurrency = transactionsByMember.get(transaction.userId) ?? new Map();
    const group = byCurrency.get(transaction.currency);
    if (group) {
      group.push(transaction);
    } else {
      byCurrency.set(transaction.currency, [transaction]);
    }
    transactionsByMember.set(transaction.userId, byCurrency);
  }

  const contributionTotalsByGoal = new Map<string, Decimal>();
  const contributionsByMember = new Map<string | null, Map<Currency, Decimal>>();
  const currencyByGoal = new Map(goals.map((goal) => [goal.id, goal.currency]));
  for (const contribution of contributions) {
    const goalCurrency = currencyByGoal.get(contribution.goalId);
    if (goalCurrency === undefined) {
      continue;
    }

    contributionTotalsByGoal.set(
      contribution.goalId,
      (contributionTotalsByGoal.get(contribution.goalId) ?? new Decimal(0)).plus(
        contribution.amount,
      ),
    );

    const byCurrency = contributionsByMember.get(contribution.userId) ?? new Map();
    byCurrency.set(
      goalCurrency,
      (byCurrency.get(goalCurrency) ?? new Decimal(0)).plus(contribution.amount),
    );
    contributionsByMember.set(contribution.userId, byCurrency);
  }

  const accumulators = new Map<string | null, MemberAccumulator>();
  const accumulatorFor = (userId: string | null, currency: Currency) => {
    const byCurrency = accumulators.get(userId) ?? new Map();
    accumulators.set(userId, byCurrency);
    const totals = byCurrency.get(currency) ?? {
      income: new Decimal(0),
      expenses: new Decimal(0),
      goalContributions: new Decimal(0),
    };
    byCurrency.set(currency, totals);
    return totals;
  };

  for (const [userId, byCurrency] of transactionsByMember) {
    for (const [currency, rows] of byCurrency) {
      const totals = computeMonthlyTotals(rows, { currency });
      const accumulator = accumulatorFor(userId, currency);
      accumulator.income = totals.income;
      accumulator.expenses = totals.expenses;
    }
  }

  for (const [userId, byCurrency] of contributionsByMember) {
    for (const [currency, amount] of byCurrency) {
      accumulatorFor(userId, currency).goalContributions = amount;
    }
  }

  const knownMembers = new Set(input.members.map((member) => member.userId));
  const members: HouseholdMemberView[] = input.members.map((member) => {
    const accumulator = accumulators.get(member.userId);
    return {
      userId: member.userId,
      label: member.label,
      hasSharedData: (accumulator?.size ?? 0) > 0,
      byCurrency: accumulator ? memberCurrency(accumulator) : [],
    };
  });

  // A removed member's shared rows still count in the totals: say so instead of hiding
  // them, which would make the member table disagree with the month totals.
  for (const [userId, accumulator] of accumulators) {
    if (userId !== null && knownMembers.has(userId)) {
      continue;
    }
    members.push({
      userId,
      label: userId === null ? UNATTRIBUTED_LABEL : FORMER_MEMBER_LABEL,
      hasSharedData: true,
      byCurrency: memberCurrency(accumulator),
    });
  }

  const goalViews: HouseholdGoalView[] = goals.map((goal) => {
    const target = {
      id: goal.id,
      name: goal.name,
      currency: goal.currency,
      status: goal.status,
      targetAmount: goal.targetAmount,
    };

    if (goal.accountId !== null && !goal.accountShared) {
      return {
        ...target,
        progress: {
          kind: "UNKNOWN",
          reason:
            "Compte lié non partagé : la progression n'est pas calculable dans la vue du foyer.",
        },
      };
    }

    const contributionSum =
      goal.accountId === null
        ? (contributionTotalsByGoal.get(goal.id) ?? null)
        : null;
    const accountBalance =
      goal.accountId === null
        ? null
        : (input.accountBalances.get(goal.accountId) ?? null);

    return {
      ...target,
      progress: computeGoalProgress(goal, accountBalance, {
        now: input.now,
        contributionSum,
      }),
    };
  });

  return {
    currencyTotals,
    envelopes,
    members,
    goals: goalViews,
    hasSharedTransactions: transactions.length > 0,
    hasSharedBudgets: envelopes.length > 0,
    hasSharedGoals: goals.length > 0,
  };
}
