import Decimal from "decimal.js";
import { monthKeysFrom, shiftMonthKey } from "@/lib/dates";
import type { Currency } from "@/lib/money";
import type { CategoryKind, TransactionType } from "./domain";

/**
 * Explainable budget recommendations (M8-05).
 *
 * A recommendation is deterministic and computed from shared rows only, over the six
 * complete months before the target month. Definitions, in one place:
 *
 * - **window**: the six months before the target month (the target itself excluded);
 * - **sample months**: the months of that window where the category/currency has at
 *   least one row. Fewer than three samples is "insufficient history", never a guess;
 * - **monthly total**: expenses as a positive magnitude (a refund reduces its month),
 *   income as received; transfers and uncategorised rows never count;
 * - **proposed amount**: the median of the sample months, rounded to the cent
 *   (half-up) — the median resists a single spiky month, which an average would carry
 *   into the proposal;
 * - **trend**: the average of the most recent half of the samples against the earlier
 *   half, as a percentage of the earlier average; below 10 % either way is "stable";
 * - **months above the envelope**: sample months whose total exceeds the current shared
 *   envelope; evidence only, never part of the proposed amount;
 * - currencies are never converted: a proposal is always per category **and** currency.
 *
 * A proposal equal to the current shared envelope is not shown (nothing to decide), and
 * a decision already recorded for the target month and formula version suppresses it.
 * Bumping `RECOMMENDATION_FORMULA_VERSION` re-opens decisions made under the old
 * formula.
 */

export const RECOMMENDATION_WINDOW_MONTHS = 6;
export const RECOMMENDATION_MIN_SAMPLE_MONTHS = 3;
export const RECOMMENDATION_FORMULA_VERSION = 1;

/** One shared transaction of the history window, as the query returns it. */
export type RecommendationHistoryRow = {
  categoryId: string;
  categoryName: string;
  categoryKind: CategoryKind;
  type: TransactionType;
  amount: Decimal;
  currency: Currency;
  /** Operation date; only its UTC month key is used. */
  operationDate: Date;
};

/** One shared budget row of the target month. */
export type RecommendationBudgetRow = {
  id: string;
  userId: string | null;
  categoryId: string;
  currency: Currency;
  amount: Decimal;
  createdAt: Date;
};

export type RecommendationTrend = "up" | "down" | "stable";

export type RecommendationEvidence = {
  formulaVersion: number;
  windowMonths: number;
  /** First and last month of the window, `YYYY-MM`. */
  windowFrom: string;
  windowTo: string;
  /** Months of the window with at least one row, oldest first. */
  sampleMonths: string[];
  /** Monthly totals in the same order as `sampleMonths`, expenses positive. */
  monthlyTotals: string[];
  median: string;
  average: string;
  min: string;
  max: string;
  trend: RecommendationTrend;
  /** Signed change between the two halves of the samples, one decimal. */
  trendPercent: string;
  /** Sample months above the current envelope; null when no shared envelope exists. */
  aboveBudgetMonths: number | null;
  /** Current shared envelope, or null when the proposal would create one. */
  currentBudget: string | null;
};

export type BudgetRecommendation = {
  categoryId: string;
  categoryName: string;
  categoryKind: CategoryKind;
  currency: Currency;
  targetYear: number;
  targetMonth: number;
  proposedAmount: Decimal;
  /** Oldest shared envelope of the target month, the one an acceptance updates. */
  currentBudget: { id: string; amount: Decimal; userId: string | null } | null;
  evidence: RecommendationEvidence;
};

export type RecommendationSet = {
  recommendations: BudgetRecommendation[];
  /** Categories with some history but fewer than the minimum sample months. */
  insufficientCategories: number;
  window: { from: string; to: string };
};

function monthKeyOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function median(values: readonly Decimal[]): Decimal {
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2 === 1
    ? sorted[middle]
    : sorted[middle - 1].plus(sorted[middle]).dividedBy(2);
}

function average(values: readonly Decimal[]): Decimal {
  return values
    .reduce((total, value) => total.plus(value), new Decimal(0))
    .dividedBy(values.length);
}

const TREND_STABLE_PERCENT = new Decimal(10);

export function buildBudgetRecommendations(input: {
  target: { year: number; month: number };
  transactions: readonly RecommendationHistoryRow[];
  budgets: readonly RecommendationBudgetRow[];
  /** `${categoryId}|${currency}` decisions already recorded for this target/version. */
  decidedKeys?: ReadonlySet<string>;
}): RecommendationSet {
  const targetKey = `${input.target.year}-${String(input.target.month).padStart(2, "0")}`;
  const windowKeys = monthKeysFrom(
    shiftMonthKey(targetKey, -RECOMMENDATION_WINDOW_MONTHS),
    RECOMMENDATION_WINDOW_MONTHS,
  );
  const windowIndex = new Map(windowKeys.map((key, index) => [key, index]));
  const decidedKeys = input.decidedKeys ?? new Set<string>();

  // The oldest shared envelope of a category/currency is the one an acceptance updates.
  const budgetByKey = new Map<string, RecommendationBudgetRow>();
  for (const budget of [...input.budgets].sort(
    (left, right) =>
      left.createdAt.getTime() - right.createdAt.getTime() ||
      left.id.localeCompare(right.id),
  )) {
    const key = `${budget.categoryId}|${budget.currency}`;
    if (!budgetByKey.has(key)) {
      budgetByKey.set(key, budget);
    }
  }

  type Group = {
    categoryId: string;
    categoryName: string;
    categoryKind: CategoryKind;
    currency: Currency;
    monthlyTotals: Decimal[];
    present: boolean[];
  };

  const groups = new Map<string, Group>();
  for (const row of input.transactions) {
    if (row.type === "TRANSFER") {
      continue;
    }

    const index = windowIndex.get(monthKeyOf(row.operationDate));
    if (index === undefined) {
      continue;
    }

    const key = `${row.categoryId}|${row.currency}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        categoryId: row.categoryId,
        categoryName: row.categoryName,
        categoryKind: row.categoryKind,
        currency: row.currency,
        monthlyTotals: windowKeys.map(() => new Decimal(0)),
        present: windowKeys.map(() => false),
      };
      groups.set(key, group);
    }

    group.monthlyTotals[index] = group.monthlyTotals[index].plus(
      row.type === "EXPENSE" ? row.amount.negated() : row.amount,
    );
    group.present[index] = true;
  }

  const recommendations: BudgetRecommendation[] = [];
  let insufficientCategories = 0;

  for (const [key, group] of groups) {
    const sampleIndexes = group.present.flatMap((present, index) =>
      present ? [index] : [],
    );
    if (sampleIndexes.length < RECOMMENDATION_MIN_SAMPLE_MONTHS) {
      insufficientCategories += 1;
      continue;
    }
    if (decidedKeys.has(key)) {
      continue;
    }

    const totals = sampleIndexes.map((index) => group.monthlyTotals[index]);
    const proposedAmount = median(totals).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    // A category whose shared history nets to nothing (refunds outweigh spending) has
    // no envelope to propose.
    if (proposedAmount.lessThanOrEqualTo(0)) {
      continue;
    }

    const currentBudget = budgetByKey.get(key) ?? null;
    if (currentBudget && currentBudget.amount.equals(proposedAmount)) {
      continue;
    }

    const sampleMonths = sampleIndexes.map((index) => windowKeys[index]);
    const half = Math.floor(totals.length / 2);
    const earlier = average(totals.slice(0, half));
    const recent = average(totals.slice(half));
    const trendPercent = earlier.isZero()
      ? recent.isZero()
        ? new Decimal(0)
        : new Decimal(100)
      : recent
          .minus(earlier)
          .dividedBy(earlier.abs())
          .times(100)
          .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
    const trend: RecommendationTrend = trendPercent.abs().lessThan(TREND_STABLE_PERCENT)
      ? "stable"
      : trendPercent.isPositive()
        ? "up"
        : "down";

    recommendations.push({
      categoryId: group.categoryId,
      categoryName: group.categoryName,
      categoryKind: group.categoryKind,
      currency: group.currency,
      targetYear: input.target.year,
      targetMonth: input.target.month,
      proposedAmount,
      currentBudget: currentBudget
        ? {
            id: currentBudget.id,
            amount: currentBudget.amount,
            userId: currentBudget.userId,
          }
        : null,
      evidence: {
        formulaVersion: RECOMMENDATION_FORMULA_VERSION,
        windowMonths: RECOMMENDATION_WINDOW_MONTHS,
        windowFrom: windowKeys[0],
        windowTo: windowKeys[windowKeys.length - 1],
        sampleMonths,
        monthlyTotals: totals.map((total) =>
          total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
        ),
        median: proposedAmount.toFixed(2),
        average: average(totals)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toFixed(2),
        min: Decimal.min(...totals).toFixed(2),
        max: Decimal.max(...totals).toFixed(2),
        trend,
        trendPercent: trendPercent.toFixed(1),
        aboveBudgetMonths: currentBudget
          ? totals.filter((total) => total.greaterThan(currentBudget.amount)).length
          : null,
        currentBudget: currentBudget ? currentBudget.amount.toFixed(2) : null,
      },
    });
  }

  recommendations.sort((left, right) => {
    if (left.categoryKind !== right.categoryKind) {
      return left.categoryKind === "EXPENSE" ? -1 : 1;
    }
    const byName = left.categoryName.localeCompare(right.categoryName, "fr");
    return byName !== 0 ? byName : left.currency.localeCompare(right.currency);
  });

  return {
    recommendations,
    insufficientCategories,
    window: {
      from: windowKeys[0],
      to: windowKeys[windowKeys.length - 1],
    },
  };
}

