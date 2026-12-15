import Decimal from "decimal.js";
import { z } from "zod";
import { monthKeysFrom, shiftMonthKey } from "@/lib/dates";
import { SUPPORTED_CURRENCIES, type Currency } from "@/lib/money";
import { occurrenceDatesForMonth } from "@/modules/budget/recurrence";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import {
  confidenceForSampleMonths,
  MIN_SAMPLE_MONTHS,
  STATISTICS_WINDOW_MONTHS,
  summarizeMonthlySeries,
  type SeasonalEvidence,
  type SeriesTrend,
} from "@/modules/recommendations/statistics";
import {
  AI_BUDGET_DIMENSIONS,
  type AiBudget,
  type AiBudgetDimension,
} from "./budgets";
import { periodCost, SUBSCRIPTION_TAG, type AiSubscription } from "./subscriptions";

/**
 * AI spend threshold recommendations (M17-02).
 *
 * Deterministic, computed from the AI cost ledger and the subscription register, never
 * converted across currencies. Definitions, in one place:
 *
 * - **window**: the 24 complete months before the target month (statistics module);
 * - **targets**: one workspace-wide cap per currency with history (create or adjust)
 *   plus every existing `AiBudget` scope with enough history (adjust only);
 * - **sample months**: months of the window with at least one ledger entry in the scope
 *   and currency (metered or subscription). Fewer than three samples → no proposal;
 * - **metered history**: ledger entries in scope without the `subscription` tag, summed
 *   per sample month (signed amounts, refunds included; a month with only subscription
 *   entries has a metered total of 0);
 * - **baseline**: the statistics baseline with the upper-median measure — the target
 *   calendar month's upper median when seasonality is supported (≥ 2 distinct years for
 *   that month and ≥ 12 sample months), otherwise the overall upper median;
 * - **scheduled recurring**: subscription renewals due in the target month
 *   (`occurrenceDatesForMonth` + `periodCost`, cancelled subscriptions respected,
 *   same currency). Renewals are added only where the ledger attributes renewal
 *   entries to the scope under the existing spend rule: `workspace` (all) and
 *   `developer` (ownerId match); provider/project/client/agent caps use metered history
 *   alone (`unattributed`);
 * - **proposal**: `scheduled recurring + baseline`, rounded half-up; skipped when not
 *   positive or equal to the current cap;
 * - **confidence**: 3 sample months = LOW, 4–5 = MEDIUM, 6+ = HIGH;
 * - **outcome**: once the target month is closed and the scope has entries, the actual
 *   spend of the month is compared with the applied cap — above it `EXCEEDED`,
 *   otherwise `WITHIN_CAP`. No entries → no outcome (missing data is not zero).
 */

export const AI_RECOMMENDATION_KIND = "AI_SPEND_THRESHOLD";
export const AI_RECOMMENDATION_FORMULA_VERSION = 1;
export const AI_RECOMMENDATION_WINDOW_MONTHS = STATISTICS_WINDOW_MONTHS;
/** Upper bound on ledger rows one recommendation read inspects. */
export const AI_RECOMMENDATION_ROW_LIMIT = 10_000;

export const AI_SPEND_OUTCOMES = ["WITHIN_CAP", "EXCEEDED"] as const;
export type AiSpendOutcomeCode = (typeof AI_SPEND_OUTCOMES)[number];

export function isAiSpendOutcome(value: unknown): value is AiSpendOutcomeCode {
  return (
    typeof value === "string" &&
    (AI_SPEND_OUTCOMES as readonly string[]).includes(value)
  );
}

export type AiSpendHistoryRow = {
  periodStart: Date;
  amount: Decimal;
  currency: Currency;
  sourceProvider: string | null;
  projectId: string | null;
  clientId: string | null;
  developerId: string | null;
  agentId: string | null;
  tags: readonly string[];
};

export type AiRecommendationScope = {
  dimension: AiBudgetDimension;
  dimensionValue: string;
  currency: Currency;
};

export function aiScopeKey(scope: {
  dimension: string;
  dimensionValue: string;
  currency: string;
}): string {
  return `${scope.dimension}|${scope.dimensionValue}|${scope.currency}`;
}

export type AiRecurringAttribution = "workspace" | "owner" | "unattributed";

export type AiSpendRecommendationEvidence = {
  formulaVersion: number;
  windowMonths: number;
  windowFrom: string;
  windowTo: string;
  dimension: AiBudgetDimension;
  dimensionValue: string;
  currency: Currency;
  sampleMonths: string[];
  /** Metered totals (subscription-tagged entries excluded), one per sample month. */
  meteredTotals: string[];
  median: string;
  upperMedian: string;
  average: string;
  min: string;
  max: string;
  trend: SeriesTrend;
  trendPercent: string;
  baseline: string;
  seasonal: SeasonalEvidence;
  scheduledRecurring: string;
  recurringCount: number;
  recurringAttribution: AiRecurringAttribution;
  currentBudget: string | null;
};

export type AiSpendRecommendationAction = {
  type: typeof AI_RECOMMENDATION_KIND;
  dimension: AiBudgetDimension;
  dimensionValue: string;
  currency: Currency;
  year: number;
  month: number;
  /** Exact decimal string of the cap to write. */
  amount: string;
};

export type AiSpendRecommendationPreviousState =
  | { createdBudgetId: string }
  | { budgetId: string; previousAmount: string };

export type AiSpendRecommendation = {
  kind: typeof AI_RECOMMENDATION_KIND;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: RecommendationConfidence;
  scope: AiRecommendationScope;
  targetYear: number;
  targetMonth: number;
  proposedAmount: Decimal;
  currentBudget: { id: string; amount: Decimal } | null;
  evidence: AiSpendRecommendationEvidence;
  proposedAction: AiSpendRecommendationAction;
};

export type AiSpendRecommendationSet = {
  recommendations: AiSpendRecommendation[];
  /** Scopes with some history but fewer than the minimum sample months. */
  insufficientScopes: number;
  window: { from: string; to: string };
};

export type AiSpendOutcomeEvidence = {
  dimension: AiBudgetDimension;
  dimensionValue: string;
  currency: Currency;
  total: string;
  cap: string;
  difference: string;
};

export type AiSpendOutcome = {
  code: AiSpendOutcomeCode;
  evidence: AiSpendOutcomeEvidence;
};

const DIMENSION_CODES = AI_BUDGET_DIMENSIONS.map(({ code }) => code) as [
  AiBudgetDimension,
  ...AiBudgetDimension[],
];

const amountText = /^-?\d+\.\d{2}$/;

const actionSchema = z.object({
  type: z.literal(AI_RECOMMENDATION_KIND),
  dimension: z.enum(DIMENSION_CODES),
  dimensionValue: z.string().max(128),
  currency: z.enum(SUPPORTED_CURRENCIES),
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
  amount: z.string().regex(amountText),
});

export function parseAiSpendAction(value: unknown): AiSpendRecommendationAction | null {
  const parsed = actionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const previousStateSchema = z.union([
  z.object({ createdBudgetId: z.string().min(1) }),
  z.object({
    budgetId: z.string().min(1),
    previousAmount: z.string().regex(amountText),
  }),
]);

export function parseAiSpendPreviousState(
  value: unknown,
): AiSpendRecommendationPreviousState | null {
  const parsed = previousStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const seasonalSchema = z.object({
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
  dimension: z.enum(DIMENSION_CODES),
  dimensionValue: z.string().max(128),
  currency: z.enum(SUPPORTED_CURRENCIES),
  sampleMonths: z.array(z.string()),
  meteredTotals: z.array(z.string()),
  median: z.string(),
  upperMedian: z.string(),
  average: z.string(),
  min: z.string(),
  max: z.string(),
  trend: z.enum(["up", "down", "stable"]),
  trendPercent: z.string(),
  baseline: z.string(),
  seasonal: seasonalSchema,
  scheduledRecurring: z.string(),
  recurringCount: z.number().int(),
  recurringAttribution: z.enum(["workspace", "owner", "unattributed"]),
  currentBudget: z.string().nullable(),
});

export function parseAiSpendEvidence(
  value: unknown,
): AiSpendRecommendationEvidence | null {
  const parsed = evidenceSchema.safeParse(value);
  return parsed.success ? (parsed.data as AiSpendRecommendationEvidence) : null;
}

const outcomeEvidenceSchema = z.object({
  dimension: z.enum(DIMENSION_CODES),
  dimensionValue: z.string().max(128),
  currency: z.enum(SUPPORTED_CURRENCIES),
  total: z.string(),
  cap: z.string(),
  difference: z.string(),
});

export function parseAiSpendOutcomeEvidence(
  value: unknown,
): AiSpendOutcomeEvidence | null {
  const parsed = outcomeEvidenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Compares the closed month's actual scope spend with the applied cap. */
export function evaluateAiSpendOutcome(input: {
  scope: AiRecommendationScope;
  total: Decimal;
  cap: Decimal;
}): AiSpendOutcome {
  const total = input.total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const cap = input.cap.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return {
    code: total.greaterThan(cap) ? "EXCEEDED" : "WITHIN_CAP",
    evidence: {
      dimension: input.scope.dimension,
      dimensionValue: input.scope.dimensionValue,
      currency: input.scope.currency,
      total: total.toFixed(2),
      cap: cap.toFixed(2),
      difference: total.minus(cap).toFixed(2),
    },
  };
}

function rowMatchesScope(row: AiSpendHistoryRow, scope: AiRecommendationScope): boolean {
  if (row.currency !== scope.currency) {
    return false;
  }
  switch (scope.dimension) {
    case "workspace":
      return true;
    case "provider":
      return row.sourceProvider === scope.dimensionValue;
    case "project":
      return row.projectId === scope.dimensionValue;
    case "client":
      return row.clientId === scope.dimensionValue;
    case "developer":
      return row.developerId === scope.dimensionValue;
    case "agent":
      return row.agentId === scope.dimensionValue;
  }
}

function monthKeyOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function recurringAttributionFor(dimension: AiBudgetDimension): AiRecurringAttribution {
  if (dimension === "workspace") {
    return "workspace";
  }
  return dimension === "developer" ? "owner" : "unattributed";
}

export function buildAiSpendRecommendations(input: {
  target: { year: number; month: number };
  history: readonly AiSpendHistoryRow[];
  budgets: readonly AiBudget[];
  subscriptions: readonly Pick<
    AiSubscription,
    "provider" | "ownerId" | "currency" | "seats" | "seatPrice" | "frequency" | "startDate" | "cancelledOn"
  >[];
  /** `dimension|dimensionValue|currency` keys hidden by a current decision. */
  decidedKeys?: ReadonlySet<string>;
}): AiSpendRecommendationSet {
  const targetKey = `${input.target.year}-${String(input.target.month).padStart(2, "0")}`;
  const windowKeys = monthKeysFrom(
    shiftMonthKey(targetKey, -AI_RECOMMENDATION_WINDOW_MONTHS),
    AI_RECOMMENDATION_WINDOW_MONTHS,
  );
  const windowIndex = new Map(windowKeys.map((key, index) => [key, index]));
  const decidedKeys = input.decidedKeys ?? new Set<string>();

  const budgetsByKey = new Map<string, AiBudget>();
  for (const budget of input.budgets) {
    budgetsByKey.set(aiScopeKey(budget), budget);
  }

  const scopes = new Map<string, AiRecommendationScope>();
  for (const row of input.history) {
    if (!windowIndex.has(monthKeyOf(row.periodStart))) {
      continue;
    }
    const scope: AiRecommendationScope = {
      dimension: "workspace",
      dimensionValue: "",
      currency: row.currency,
    };
    scopes.set(aiScopeKey(scope), scope);
  }
  for (const budget of input.budgets) {
    const scope: AiRecommendationScope = {
      dimension: budget.dimension,
      dimensionValue: budget.dimensionValue,
      currency: budget.currency,
    };
    scopes.set(aiScopeKey(scope), scope);
  }

  const recommendations: AiSpendRecommendation[] = [];
  let insufficientScopes = 0;

  for (const [key, scope] of scopes) {
    if (decidedKeys.has(key)) {
      continue;
    }

    const buckets = new Map<string, { present: boolean; metered: Decimal }>();
    for (const row of input.history) {
      const monthKey = monthKeyOf(row.periodStart);
      if (!windowIndex.has(monthKey) || !rowMatchesScope(row, scope)) {
        continue;
      }
      const bucket = buckets.get(monthKey) ?? {
        present: false,
        metered: new Decimal(0),
      };
      bucket.present = true;
      if (!row.tags.includes(SUBSCRIPTION_TAG)) {
        bucket.metered = bucket.metered.plus(row.amount);
      }
      buckets.set(monthKey, bucket);
    }

    const sampleMonths = windowKeys.filter((monthKey) => buckets.get(monthKey)?.present);
    if (sampleMonths.length < MIN_SAMPLE_MONTHS) {
      insufficientScopes += 1;
      continue;
    }

    const summary = summarizeMonthlySeries({
      samples: sampleMonths.map((monthKey) => ({
        monthKey,
        total: buckets.get(monthKey)?.metered ?? new Decimal(0),
      })),
      targetMonth: input.target.month,
      measure: "upperMedian",
    });
    const baseline = new Decimal(summary.baseline);

    const attribution = recurringAttributionFor(scope.dimension);
    let scheduledRecurring = new Decimal(0);
    let recurringCount = 0;
    if (attribution !== "unattributed") {
      for (const subscription of input.subscriptions) {
        if (subscription.currency !== scope.currency) {
          continue;
        }
        if (attribution === "owner" && subscription.ownerId !== scope.dimensionValue) {
          continue;
        }
        const dates = occurrenceDatesForMonth(
          {
            startDate: subscription.startDate,
            endDate: null,
            frequency: subscription.frequency,
          },
          input.target.year,
          input.target.month,
        ).filter(
          (date) => subscription.cancelledOn === null || date < subscription.cancelledOn,
        );
        if (dates.length === 0) {
          continue;
        }
        scheduledRecurring = scheduledRecurring.plus(
          periodCost(subscription).times(dates.length),
        );
        recurringCount += dates.length;
      }
    }

    const proposedAmount = scheduledRecurring
      .plus(baseline)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (proposedAmount.lessThanOrEqualTo(0)) {
      continue;
    }

    const currentBudget = budgetsByKey.get(key) ?? null;
    if (currentBudget && currentBudget.amount.equals(proposedAmount)) {
      continue;
    }

    recommendations.push({
      kind: AI_RECOMMENDATION_KIND,
      subjectKey: key,
      periodKey: targetKey,
      formulaVersion: AI_RECOMMENDATION_FORMULA_VERSION,
      confidence: confidenceForSampleMonths(sampleMonths.length),
      scope,
      targetYear: input.target.year,
      targetMonth: input.target.month,
      proposedAmount,
      currentBudget: currentBudget
        ? { id: currentBudget.id, amount: currentBudget.amount }
        : null,
      proposedAction: {
        type: AI_RECOMMENDATION_KIND,
        dimension: scope.dimension,
        dimensionValue: scope.dimensionValue,
        currency: scope.currency,
        year: input.target.year,
        month: input.target.month,
        amount: proposedAmount.toFixed(2),
      },
      evidence: {
        formulaVersion: AI_RECOMMENDATION_FORMULA_VERSION,
        windowMonths: AI_RECOMMENDATION_WINDOW_MONTHS,
        windowFrom: windowKeys[0],
        windowTo: windowKeys[windowKeys.length - 1],
        dimension: scope.dimension,
        dimensionValue: scope.dimensionValue,
        currency: scope.currency,
        sampleMonths: summary.sampleMonths,
        meteredTotals: summary.monthlyTotals,
        median: summary.median,
        upperMedian: summary.upperMedian,
        average: summary.average,
        min: summary.min,
        max: summary.max,
        trend: summary.trend,
        trendPercent: summary.trendPercent,
        baseline: baseline.toFixed(2),
        seasonal: summary.seasonal,
        scheduledRecurring: scheduledRecurring.toFixed(2),
        recurringCount,
        recurringAttribution: attribution,
        currentBudget: currentBudget ? currentBudget.amount.toFixed(2) : null,
      },
    });
  }

  const dimensionOrder = new Map(
    AI_BUDGET_DIMENSIONS.map(({ code }, index) => [code, index]),
  );
  recommendations.sort((left, right) => {
    const byDimension =
      (dimensionOrder.get(left.scope.dimension) ?? 0) -
      (dimensionOrder.get(right.scope.dimension) ?? 0);
    if (byDimension !== 0) {
      return byDimension;
    }
    const byValue = left.scope.dimensionValue.localeCompare(
      right.scope.dimensionValue,
      "fr",
    );
    return byValue !== 0 ? byValue : left.scope.currency.localeCompare(right.scope.currency);
  });

  return {
    recommendations,
    insufficientScopes,
    window: {
      from: windowKeys[0],
      to: windowKeys[windowKeys.length - 1],
    },
  };
}
