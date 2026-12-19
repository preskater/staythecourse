import Decimal from "decimal.js";
import { z } from "zod";
import { monthKeysFrom, shiftMonthKey } from "@/lib/dates";
import { SUPPORTED_CURRENCIES, type Currency } from "@/lib/money";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import {
  confidenceForSampleMonths,
  MIN_SAMPLE_MONTHS,
  STATISTICS_WINDOW_MONTHS,
  summarizeMonthlySeries,
  type SeasonalEvidence,
  type SeriesTrend,
} from "@/modules/recommendations/statistics";
import { CATEGORY_KINDS, type CategoryKind, type TransactionType } from "./domain";
import { occurrenceDatesForMonth, type RecurrenceFrequency } from "./recurrence";

/**
 * Explainable budget recommendations (M8-05, generalised by M17-01, formula v2 M17-02).
 *
 * A recommendation is deterministic and computed from shared rows only, over the 24
 * complete months before the target month. Definitions, in one place:
 *
 * - **window**: the 24 months before the target month (the target itself excluded);
 * - **sample months**: the months of that window where the category/currency has at
 *   least one row. Fewer than three samples is "insufficient history", never a guess;
 * - **monthly total**: expenses as a positive magnitude (a refund reduces its month),
 *   income as received; transfers and uncategorised rows never count;
 * - **baseline**: the statistics baseline (`recommendations/statistics.ts`) — the
 *   target calendar month's median when seasonality is supported (≥ 2 distinct years
 *   for that month and ≥ 12 sample months), otherwise the overall median;
 * - **recurring floor**: shared recurring entries of the same category, direction and
 *   currency due in the target month form a floor — the proposal is
 *   `max(baseline, recurring total)`. Confirmed recurring occurrences are already in the
 *   monthly history, so the floor never adds them a second time;
 * - **proposed amount**: rounded to the cent (half-up), skipped when not positive or
 *   equal to the current shared envelope;
 * - **trend**: evidence only (see statistics), never extrapolated;
 * - **months above the envelope**: sample months whose total exceeds the current shared
 *   envelope; evidence only, never part of the proposed amount;
 * - **confidence** (M17-01): 3 sample months = LOW, 4–5 = MEDIUM, 6+ = HIGH;
 * - **outcome** (M17-01): once the target month is closed, shared spending (or income)
 *   of the category/currency is compared with the accepted envelope — expenses <=
 *   envelope is WITHIN_ENVELOPE, above it EXCEEDED; income >= envelope is TARGET_MET,
 *   below it BELOW_TARGET;
 * - currencies are never converted: a proposal is always per category **and** currency.
 *
 * A decision that is still current for the target month and formula version hides the
 * proposal. Formula version 2 widens the window and adds seasonality and the recurring
 * floor, re-opening decisions made under v1.
 */

export const RECOMMENDATION_WINDOW_MONTHS = STATISTICS_WINDOW_MONTHS;
export const RECOMMENDATION_MIN_SAMPLE_MONTHS = MIN_SAMPLE_MONTHS;
export const RECOMMENDATION_FORMULA_VERSION = 2;
export const BUDGET_RECOMMENDATION_KIND = "BUDGET_ENVELOPE";

export const BUDGET_OUTCOMES = [
  "WITHIN_ENVELOPE",
  "EXCEEDED",
  "TARGET_MET",
  "BELOW_TARGET",
] as const;
export type BudgetRecommendationOutcome = (typeof BUDGET_OUTCOMES)[number];

export function isBudgetRecommendationOutcome(
  value: unknown,
): value is BudgetRecommendationOutcome {
  return (
    typeof value === "string" &&
    (BUDGET_OUTCOMES as readonly string[]).includes(value)
  );
}

export function budgetRecommendationConfidence(sampleMonths: number): RecommendationConfidence {
  return confidenceForSampleMonths(sampleMonths);
}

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

/**
 * A shared-account recurring definition, as the recurring floor reads it. Only
 * `SHARED` accounts qualify: a private account's series never enters a household
 * recommendation.
 */
export type BudgetRecurringRow = {
  categoryId: string;
  type: "INCOME" | "EXPENSE";
  /** Planned magnitude, always positive. */
  amount: Decimal;
  currency: Currency;
  frequency: RecurrenceFrequency;
  startDate: Date;
  endDate: Date | null;
};

export type RecommendationTrend = SeriesTrend;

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
  /** Statistical baseline before the recurring floor. */
  baseline: string;
  /** Seasonality evidence (target calendar month). */
  seasonal: SeasonalEvidence;
  /** Shared recurring entries due in the target month for this category/currency. */
  recurringTotal: string;
  recurringCount: number;
  /** True when the recurring floor raised the proposal above the baseline. */
  recurringApplied: boolean;
};

/** Exact payload an acceptance applies; also carries the display labels of the row. */
export type BudgetRecommendationAction = {
  type: typeof BUDGET_RECOMMENDATION_KIND;
  categoryId: string;
  categoryName: string;
  categoryKind: CategoryKind;
  currency: Currency;
  year: number;
  month: number;
  /** Exact decimal string of the envelope to write. */
  amount: string;
};

/** What acceptance wrote, so undo can restore it strictly. */
export type BudgetRecommendationPreviousState =
  | { createdBudgetId: string }
  | { budgetId: string; previousAmount: string };

export type BudgetRecommendation = {
  kind: typeof BUDGET_RECOMMENDATION_KIND;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: RecommendationConfidence;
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
  proposedAction: BudgetRecommendationAction;
};

export type RecommendationSet = {
  recommendations: BudgetRecommendation[];
  /** Categories with some history but fewer than the minimum sample months. */
  insufficientCategories: number;
  window: { from: string; to: string };
};

const budgetActionSchema = z.object({
  type: z.literal(BUDGET_RECOMMENDATION_KIND),
  categoryId: z.string().min(1),
  categoryName: z.string(),
  categoryKind: z.enum(CATEGORY_KINDS),
  currency: z.enum(SUPPORTED_CURRENCIES),
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
  amount: z.string().regex(/^-?\d+\.\d{2}$/),
});

export function parseBudgetRecommendationAction(
  value: unknown,
): BudgetRecommendationAction | null {
  const parsed = budgetActionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const previousStateSchema = z.union([
  z.object({ createdBudgetId: z.string().min(1) }),
  z.object({
    budgetId: z.string().min(1),
    previousAmount: z.string().regex(/^-?\d+\.\d{2}$/),
  }),
]);

export function parseBudgetRecommendationPreviousState(
  value: unknown,
): BudgetRecommendationPreviousState | null {
  const parsed = previousStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const seasonalEvidenceSchema = z.object({
  applied: z.boolean(),
  targetMonth: z.string(),
  sameMonthSamples: z.array(z.object({ month: z.string(), total: z.string() })),
  sameMonthMedian: z.string().nullable(),
  status: z.enum(["applied", "insufficient-samples", "insufficient-years"]),
});

const evidenceSchema = z.object({
  formulaVersion: z.number().int(),
  windowMonths: z.number().int(),
  windowFrom: z.string(),
  windowTo: z.string(),
  sampleMonths: z.array(z.string()),
  monthlyTotals: z.array(z.string()),
  median: z.string(),
  average: z.string(),
  min: z.string(),
  max: z.string(),
  trend: z.enum(["up", "down", "stable"]),
  trendPercent: z.string(),
  aboveBudgetMonths: z.number().int().nullable(),
  currentBudget: z.string().nullable(),
  baseline: z.string(),
  seasonal: seasonalEvidenceSchema,
  recurringTotal: z.string(),
  recurringCount: z.number().int(),
  recurringApplied: z.boolean(),
});

export function parseBudgetRecommendationEvidence(
  value: unknown,
): RecommendationEvidence | null {
  const parsed = evidenceSchema.safeParse(value);
  return parsed.success ? (parsed.data as RecommendationEvidence) : null;
}

const outcomeEvidenceSchema = z.object({
  categoryKind: z.enum(CATEGORY_KINDS),
  total: z.string(),
  envelope: z.string(),
  difference: z.string(),
});

export type BudgetOutcomeEvidence = z.infer<typeof outcomeEvidenceSchema>;
export type BudgetOutcome = {
  code: BudgetRecommendationOutcome;
  evidence: BudgetOutcomeEvidence;
};

export function parseBudgetOutcomeEvidence(value: unknown): BudgetOutcomeEvidence | null {
  const parsed = outcomeEvidenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Compares the closed month's shared total with the accepted envelope.
 *
 * `total` follows the generator rule: expenses as a positive magnitude (refunds reduce
 * it), income as received. Nothing is converted; total and envelope share a currency.
 */
export function evaluateBudgetOutcome(input: {
  categoryKind: CategoryKind;
  total: Decimal;
  envelope: Decimal;
}): BudgetOutcome {
  const total = input.total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const envelope = input.envelope.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const code: BudgetRecommendationOutcome =
    input.categoryKind === "EXPENSE"
      ? total.lessThanOrEqualTo(envelope)
        ? "WITHIN_ENVELOPE"
        : "EXCEEDED"
      : total.greaterThanOrEqualTo(envelope)
        ? "TARGET_MET"
        : "BELOW_TARGET";

  return {
    code,
    evidence: {
      categoryKind: input.categoryKind,
      total: total.toFixed(2),
      envelope: envelope.toFixed(2),
      difference: total.minus(envelope).toFixed(2),
    },
  };
}

/** Monthly totals per `categoryId|currency` for one closed month, generator rules. */
export function aggregateBudgetTotals(
  rows: readonly RecommendationHistoryRow[],
): Map<string, Decimal> {
  const totals = new Map<string, Decimal>();
  for (const row of rows) {
    if (row.type === "TRANSFER") {
      continue;
    }
    const key = `${row.categoryId}|${row.currency}`;
    const signed = row.type === "EXPENSE" ? row.amount.negated() : row.amount;
    totals.set(key, (totals.get(key) ?? new Decimal(0)).plus(signed));
  }
  return totals;
}

function monthKeyOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export function buildBudgetRecommendations(input: {
  target: { year: number; month: number };
  transactions: readonly RecommendationHistoryRow[];
  budgets: readonly RecommendationBudgetRow[];
  /** Shared-account recurring entries; only those with an occurrence in the target month count. */
  recurring?: readonly BudgetRecurringRow[];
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

  // Recurring floor: occurrences due in the target month, per category/currency/direction.
  const recurringByKey = new Map<string, { total: Decimal; count: number }>();
  for (const entry of input.recurring ?? []) {
    const dates = occurrenceDatesForMonth(
      { startDate: entry.startDate, endDate: entry.endDate, frequency: entry.frequency },
      input.target.year,
      input.target.month,
    );
    if (dates.length === 0) {
      continue;
    }
    const key = `${entry.categoryId}|${entry.currency}|${entry.type}`;
    const current = recurringByKey.get(key) ?? { total: new Decimal(0), count: 0 };
    recurringByKey.set(key, {
      total: current.total.plus(entry.amount.times(dates.length)),
      count: current.count + dates.length,
    });
  }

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
    const summary = summarizeMonthlySeries({
      samples: sampleIndexes.map((index) => ({
        monthKey: windowKeys[index],
        total: group.monthlyTotals[index],
      })),
      targetMonth: input.target.month,
      measure: "median",
    });
    const baseline = new Decimal(summary.baseline);
    const recurring = recurringByKey.get(`${key}|${group.categoryKind}`) ?? {
      total: new Decimal(0),
      count: 0,
    };
    const proposedAmount = Decimal.max(baseline, recurring.total).toDecimalPlaces(
      2,
      Decimal.ROUND_HALF_UP,
    );
    // A category whose history nets to nothing and has no recurring commitment has no
    // envelope to propose.
    if (proposedAmount.lessThanOrEqualTo(0)) {
      continue;
    }

    const currentBudget = budgetByKey.get(key) ?? null;
    if (currentBudget && currentBudget.amount.equals(proposedAmount)) {
      continue;
    }

    const sampleMonths = summary.sampleMonths;
    const recurringApplied = recurring.total.greaterThan(baseline);

    recommendations.push({
      kind: BUDGET_RECOMMENDATION_KIND,
      subjectKey: key,
      periodKey: targetKey,
      formulaVersion: RECOMMENDATION_FORMULA_VERSION,
      confidence: budgetRecommendationConfidence(sampleMonths.length),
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
      proposedAction: {
        type: BUDGET_RECOMMENDATION_KIND,
        categoryId: group.categoryId,
        categoryName: group.categoryName,
        categoryKind: group.categoryKind,
        currency: group.currency,
        year: input.target.year,
        month: input.target.month,
        amount: proposedAmount.toFixed(2),
      },
      evidence: {
        formulaVersion: RECOMMENDATION_FORMULA_VERSION,
        windowMonths: RECOMMENDATION_WINDOW_MONTHS,
        windowFrom: windowKeys[0],
        windowTo: windowKeys[windowKeys.length - 1],
        sampleMonths,
        monthlyTotals: summary.monthlyTotals,
        median: summary.median,
        average: summary.average,
        min: summary.min,
        max: summary.max,
        trend: summary.trend,
        trendPercent: summary.trendPercent,
        aboveBudgetMonths: currentBudget
          ? totals.filter((total) => total.greaterThan(currentBudget.amount)).length
          : null,
        currentBudget: currentBudget ? currentBudget.amount.toFixed(2) : null,
        baseline: baseline.toFixed(2),
        seasonal: summary.seasonal,
        recurringTotal: recurring.total.toFixed(2),
        recurringCount: recurring.count,
        recurringApplied,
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

