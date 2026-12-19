import Decimal from "decimal.js";
import type { RecommendationConfidence } from "./domain";

/**
 * Deterministic monthly-series statistics shared by recommendation kinds (M17-02).
 *
 * No I/O and no clock: callers pass the complete months of the window and the target
 * month. Definitions, in one place:
 *
 * - **window**: the 24 complete months before the target month (two years, the minimum
 *   to observe a seasonal pattern); the target month itself is excluded;
 * - **samples**: months of the window with data for the subject and currency, oldest
 *   first. Fewer than three samples is insufficient — a kind emits nothing;
 * - **median / upper median**: the overall median, and the median of the sorted upper
 *   half (`slice(floor(n / 2))`) used for caps: one spike or low month is not enough
 *   to dominate it;
 * - **seasonality**: applied only when the target calendar month has data in at least
 *   two distinct years AND the series has at least 12 sample months in the window.
 *   Then the baseline is the target-month median (or upper median) across years;
 *   otherwise the baseline is the measure over all samples. Insufficient data never
 *   invents a seasonal adjustment;
 * - **trend**: the average of the most recent half of the samples against the earlier
 *   half, as a percentage of the earlier average; below 10 % either way is "stable".
 *   Trend is evidence only — no kind extrapolates it;
 * - **confidence**: 3 sample months = LOW, 4–5 = MEDIUM, 6 or more = HIGH.
 */

export const STATISTICS_WINDOW_MONTHS = 24;
export const MIN_SAMPLE_MONTHS = 3;
export const SEASONALITY_MIN_SAMPLE_MONTHS = 12;
export const SEASONALITY_MIN_YEARS = 2;

const TREND_STABLE_PERCENT = new Decimal(10);

export type MonthlySample = {
  /** `YYYY-MM`. */
  monthKey: string;
  total: Decimal;
};

export type SeriesTrend = "up" | "down" | "stable";

export type SeasonalStatus =
  | "applied"
  | "insufficient-samples"
  | "insufficient-years";

export type SeasonalEvidence = {
  applied: boolean;
  /** Target calendar month, `01`–`12`. */
  targetMonth: string;
  /** Samples of the target calendar month in the window, oldest first. */
  sameMonthSamples: { month: string; total: string }[];
  /** Median of the target-month samples, or `null` when there are none. */
  sameMonthMedian: string | null;
  status: SeasonalStatus;
};

export type SeriesSummary = {
  sampleMonths: string[];
  monthlyTotals: string[];
  median: string;
  upperMedian: string;
  average: string;
  min: string;
  max: string;
  trend: SeriesTrend;
  trendPercent: string;
  /** The baseline the kind proposes from (seasonal when applied). */
  baseline: string;
  seasonal: SeasonalEvidence;
};

export type BaselineMeasure = "median" | "upperMedian";

function round2(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function medianOf(values: readonly Decimal[]): Decimal {
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : sorted[middle - 1].plus(sorted[middle]).dividedBy(2);
}

function averageOf(values: readonly Decimal[]): Decimal {
  return values
    .reduce((total, value) => total.plus(value), new Decimal(0))
    .dividedBy(values.length);
}

/** Median of the sorted values. */
export function median(values: readonly Decimal[]): Decimal {
  return medianOf(values);
}

/** Median of the sorted upper half: `slice(floor(n / 2))`; resists a single spike. */
export function upperMedian(values: readonly Decimal[]): Decimal {
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  return medianOf(sorted.slice(Math.floor(sorted.length / 2)));
}

/** Confidence from the number of sample months (M17-01 vocabulary). */
export function confidenceForSampleMonths(sampleMonths: number): RecommendationConfidence {
  if (sampleMonths <= 3) {
    return "LOW";
  }
  return sampleMonths <= 5 ? "MEDIUM" : "HIGH";
}

export function summarizeMonthlySeries(input: {
  samples: readonly MonthlySample[];
  /** 1-based target month. */
  targetMonth: number;
  measure?: BaselineMeasure;
}): SeriesSummary {
  const sorted = [...input.samples].sort((left, right) =>
    left.monthKey.localeCompare(right.monthKey),
  );
  if (sorted.length === 0) {
    throw new Error("summarizeMonthlySeries requires at least one sample.");
  }

  const targetSuffix = String(input.targetMonth).padStart(2, "0");
  const sameMonth = sorted.filter((sample) => sample.monthKey.slice(5, 7) === targetSuffix);
  const sameYears = new Set(sameMonth.map((sample) => sample.monthKey.slice(0, 4)));

  let status: SeasonalStatus;
  if (sorted.length < SEASONALITY_MIN_SAMPLE_MONTHS) {
    status = "insufficient-samples";
  } else if (sameYears.size < SEASONALITY_MIN_YEARS) {
    status = "insufficient-years";
  } else {
    status = "applied";
  }

  const applied = status === "applied";
  const totals = sorted.map((sample) => sample.total);
  const sameMonthTotals = sameMonth.map((sample) => sample.total);
  const measure = input.measure === "upperMedian" ? upperMedian : median;
  const baseline = round2(measure(applied ? sameMonthTotals : totals));

  const half = Math.floor(totals.length / 2);
  const earlier = averageOf(totals.slice(0, half));
  const recent = averageOf(totals.slice(half));
  const trendPercent = earlier.isZero()
    ? recent.isZero()
      ? new Decimal(0)
      : new Decimal(100)
    : recent
        .minus(earlier)
        .dividedBy(earlier.abs())
        .times(100)
        .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  const trend: SeriesTrend = trendPercent.abs().lessThan(TREND_STABLE_PERCENT)
    ? "stable"
    : trendPercent.isPositive()
      ? "up"
      : "down";

  return {
    sampleMonths: sorted.map((sample) => sample.monthKey),
    monthlyTotals: totals.map((total) => round2(total).toFixed(2)),
    median: round2(medianOf(totals)).toFixed(2),
    upperMedian: round2(upperMedian(totals)).toFixed(2),
    average: round2(averageOf(totals)).toFixed(2),
    min: round2(Decimal.min(...totals)).toFixed(2),
    max: round2(Decimal.max(...totals)).toFixed(2),
    trend,
    trendPercent: trendPercent.toFixed(1),
    baseline: baseline.toFixed(2),
    seasonal: {
      applied,
      targetMonth: targetSuffix,
      sameMonthSamples: sameMonth.map((sample) => ({
        month: sample.monthKey,
        total: round2(sample.total).toFixed(2),
      })),
      sameMonthMedian:
        sameMonthTotals.length === 0
          ? null
          : round2(medianOf(sameMonthTotals)).toFixed(2),
      status,
    },
  };
}
