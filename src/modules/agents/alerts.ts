import Decimal from "decimal.js";
import {
  aiCostAcceptanceFingerprint,
  growingReworkFingerprint,
  type AlertCandidate,
  type AlertRuleConfig,
} from "@/modules/alerts/domain";
import { MIN_METRIC_SAMPLE } from "./metrics";

/**
 * Agent margin-risk alert rules (M15-06): pure evaluators, no I/O.
 *
 * Deterministic, on the shared alert lifecycle, silent on missing data:
 *
 * - GROWING_REWORK: distinct REVERT/DEFECT/ROLLBACK signals per calendar month; fires
 *   when the previous month has at least one signal, the current month has more, and
 *   the increase reaches the configured percent of the previous count.
 * - AI_COST_ACCEPTANCE_DROP: per currency, when the current month's AI cost strictly
 *   increases by at least the configured percent over the previous month AND the
 *   workspace acceptance rate (ACCEPTED ÷ runs with a known outcome) is strictly
 *   lower than the previous month. Quiet unless the previous cost is positive and
 *   both months have at least MIN_METRIC_SAMPLE known-outcome runs.
 */

export type GrowingReworkCounts = {
  current: number;
  previous: number;
};

export function evaluateGrowingRework(
  counts: GrowingReworkCounts,
  rule: AlertRuleConfig,
  options: { monthKey: string; previousMonthKey: string },
): AlertCandidate[] {
  if (!rule.enabled) return [];
  if (counts.previous < 1 || counts.current <= counts.previous) return [];

  const threshold = rule.thresholdPercent ?? new Decimal(50);
  const increase = counts.current - counts.previous;
  // Exact comparison: increase ≥ previous × threshold / 100.
  if (new Decimal(increase).times(100).lessThan(new Decimal(counts.previous).times(threshold))) {
    return [];
  }

  const growthPercent = new Decimal(increase).dividedBy(counts.previous).times(100);

  return [
    {
      kind: "GROWING_REWORK",
      fingerprint: growingReworkFingerprint(options.monthKey),
      inputs: {
        month: options.monthKey,
        previousMonth: options.previousMonthKey,
        currentSignals: String(counts.current),
        previousSignals: String(counts.previous),
        growthPercent: growthPercent.toFixed(1),
        thresholdPercent: threshold.toFixed(1),
      },
    },
  ];
}

export type AiCostAcceptanceRow = {
  currency: string;
  currentCost: Decimal;
  previousCost: Decimal;
  currentAccepted: number;
  currentKnown: number;
  previousAccepted: number;
  previousKnown: number;
};

export function evaluateAiCostAcceptance(
  rows: readonly AiCostAcceptanceRow[],
  rule: AlertRuleConfig,
  options: { monthKey: string; previousMonthKey: string },
): AlertCandidate[] {
  if (!rule.enabled) return [];
  const threshold = rule.thresholdPercent ?? new Decimal(20);
  const candidates: AlertCandidate[] = [];

  const ordered = [...rows].sort((left, right) => left.currency.localeCompare(right.currency));

  for (const row of ordered) {
    if (!row.previousCost.greaterThan(0)) continue;
    if (!row.currentCost.greaterThan(row.previousCost)) continue;
    if (row.currentKnown < MIN_METRIC_SAMPLE || row.previousKnown < MIN_METRIC_SAMPLE) continue;

    const costGrowthPercent = row.currentCost
      .minus(row.previousCost)
      .dividedBy(row.previousCost)
      .times(100);
    if (costGrowthPercent.lessThan(threshold)) continue;

    // Acceptance must be strictly lower: currentAccepted/currentKnown < prev/prevKnown.
    if (row.currentAccepted * row.previousKnown >= row.previousAccepted * row.currentKnown) {
      continue;
    }

    const currentPercent = new Decimal(row.currentAccepted).dividedBy(row.currentKnown).times(100);
    const previousPercent = new Decimal(row.previousAccepted).dividedBy(row.previousKnown).times(100);

    candidates.push({
      kind: "AI_COST_ACCEPTANCE_DROP",
      fingerprint: aiCostAcceptanceFingerprint(row.currency, options.monthKey),
      inputs: {
        currency: row.currency,
        month: options.monthKey,
        previousMonth: options.previousMonthKey,
        currentCost: row.currentCost.toFixed(2),
        previousCost: row.previousCost.toFixed(2),
        costGrowthPercent: costGrowthPercent.toFixed(1),
        currentAcceptancePercent: currentPercent.toFixed(1),
        previousAcceptancePercent: previousPercent.toFixed(1),
        currentAccepted: String(row.currentAccepted),
        currentKnown: String(row.currentKnown),
        previousAccepted: String(row.previousAccepted),
        previousKnown: String(row.previousKnown),
        thresholdPercent: threshold.toFixed(1),
      },
    });
  }

  return candidates;
}
