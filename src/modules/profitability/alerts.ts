import Decimal from "decimal.js";
import { toDateOnlyString } from "@/lib/dates";
import {
  projectBudgetOverrunFingerprint,
  projectMarginErosionFingerprint,
  type AlertCandidate,
  type AlertRuleConfig,
} from "@/modules/alerts/domain";

/**
 * Project margin-risk alert rules (M15-06): pure evaluators, no I/O.
 *
 * Both rules are deterministic, reuse the shared alert lifecycle (fingerprint identity,
 * dismissal and automatic resolution) and stay silent when their data is missing:
 *
 * - PROJECT_BUDGET_OVERRUN: per project and currency, overrun % = (retained forecast
 *   total − implied estimate total) ÷ implied estimate total × 100; fires when the
 *   implied total is positive and the overrun is strictly above the configured margin.
 *   Missing estimate, end date or forecast total → silent, never zero.
 * - PROJECT_MARGIN_EROSION: per project and currency over the current calendar month,
 *   margin rate = contribution margin ÷ recognised revenue × 100; fires when revenue
 *   is positive and the rate is strictly below the configured target.
 */

export type ProjectBudgetOverrunInput = {
  projectId: string;
  projectName: string;
  currency: string;
  /** Implied completion total of the latest manual estimate. */
  impliedTotal: Decimal;
  /** Retained forecast total (computed or overridden). */
  retainedTotal: Decimal;
  /** Calendar day the estimate was stated for. */
  estimateDate: Date;
};

export function evaluateProjectBudgetOverrun(
  rows: readonly ProjectBudgetOverrunInput[],
  rule: AlertRuleConfig,
  options: { monthKey: string },
): AlertCandidate[] {
  if (!rule.enabled) return [];
  const threshold = rule.thresholdPercent ?? new Decimal(0);
  const candidates: AlertCandidate[] = [];

  const ordered = [...rows].sort(
    (left, right) =>
      left.projectName.localeCompare(right.projectName, "fr") ||
      left.currency.localeCompare(right.currency) ||
      left.projectId.localeCompare(right.projectId),
  );

  for (const row of ordered) {
    if (!row.impliedTotal.greaterThan(0)) continue;
    if (!row.retainedTotal.greaterThan(row.impliedTotal)) continue;

    const overrun = row.retainedTotal.minus(row.impliedTotal);
    const overrunPercent = overrun.dividedBy(row.impliedTotal).times(100);
    if (overrunPercent.lessThanOrEqualTo(threshold)) continue;

    candidates.push({
      kind: "PROJECT_BUDGET_OVERRUN",
      fingerprint: projectBudgetOverrunFingerprint(row.projectId, row.currency, options.monthKey),
      inputs: {
        projectName: row.projectName,
        currency: row.currency,
        month: options.monthKey,
        impliedTotal: row.impliedTotal.toFixed(2),
        retainedTotal: row.retainedTotal.toFixed(2),
        overrun: overrun.toFixed(2),
        overrunPercent: overrunPercent.toFixed(1),
        estimateDate: toDateOnlyString(row.estimateDate),
        thresholdPercent: threshold.toFixed(1),
      },
    });
  }

  return candidates;
}

export type ProjectMarginInput = {
  projectId: string;
  projectName: string;
  currency: string;
  revenue: Decimal;
  contributionMargin: Decimal;
};

export function evaluateProjectMarginErosion(
  rows: readonly ProjectMarginInput[],
  rule: AlertRuleConfig,
  options: { monthKey: string },
): AlertCandidate[] {
  if (!rule.enabled) return [];
  const threshold = rule.thresholdPercent ?? new Decimal(20);
  const candidates: AlertCandidate[] = [];

  const ordered = [...rows].sort(
    (left, right) =>
      left.projectName.localeCompare(right.projectName, "fr") ||
      left.currency.localeCompare(right.currency) ||
      left.projectId.localeCompare(right.projectId),
  );

  for (const row of ordered) {
    if (!row.revenue.greaterThan(0)) continue;

    const marginPercent = row.contributionMargin.dividedBy(row.revenue).times(100);
    if (!marginPercent.lessThan(threshold)) continue;

    candidates.push({
      kind: "PROJECT_MARGIN_EROSION",
      fingerprint: projectMarginErosionFingerprint(row.projectId, row.currency, options.monthKey),
      inputs: {
        projectName: row.projectName,
        currency: row.currency,
        month: options.monthKey,
        revenue: row.revenue.toFixed(2),
        margin: row.contributionMargin.toFixed(2),
        marginPercent: marginPercent.toFixed(1),
        thresholdPercent: threshold.toFixed(1),
      },
    });
  }

  return candidates;
}
