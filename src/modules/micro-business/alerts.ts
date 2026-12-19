import Decimal from "decimal.js";
import { toDateOnlyString } from "@/lib/dates";
import {
  clientConcentrationFingerprint,
  overdueInvoiceFingerprint,
  paymentDelayPatternFingerprint,
  runwayDeteriorationFingerprint,
  upcomingObligationFingerprint,
  type AlertCandidate,
  type AlertRuleConfig,
} from "@/modules/alerts/domain";
import {
  FORECAST_HORIZON_DAYS,
  MIN_DELAY_HISTORY_SAMPLES,
  addDays,
  daysBetween,
  type CashForecastResult,
  type ForecastReceivable,
} from "./cash-forecast";
import { upcomingBusinessExpenses, type BusinessExpenseRecord } from "./expenses";

/**
 * Micro-business cash alert rules (M16-05): pure evaluators, no I/O.
 *
 * Every rule is deterministic, reuses the shared alert lifecycle (fingerprint identity,
 * dismiss/resolve semantics) and stays silent when its data is missing:
 *
 * - OVERDUE_INVOICE: outstanding manual/imported receivable due before the as-of day,
 *   late by more days than the configured grace (grace 0 -> the day after the due date).
 * - PAYMENT_DELAY_PATTERN: at least MIN_DELAY_HISTORY_SAMPLES fully paid manual invoices
 *   with a due date, rounded half-up mean delay (last payment day - due day, >= 0)
 *   reaching the configured days.
 * - CLIENT_CONCENTRATION: per currency, largest known client's share of outstanding
 *   receivables (>= 2 clients, positive total; unknown clients excluded). Share is
 *   largest / total * 100, alert when share >= configured percent.
 * - RUNWAY_DETERIORATION: per currency from the BASE 90-day cash forecast:
 *   runwayDays = 90 * (constated + estimated inflows) / estimated outflows; alert when
 *   outflows > 0 and runwayDays < configured days (strict).
 * - UPCOMING_OBLIGATION: every BusinessExpense occurrence (charge, obligation,
 *   reserve) due from the as-of day through as-of + configured days inclusive; one
 *   alert per occurrence and date.
 */

function dayOnly(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

export function evaluateOverdueInvoice(
  receivables: readonly ForecastReceivable[],
  rule: AlertRuleConfig,
  options: { asOf: Date },
): AlertCandidate[] {
  if (!rule.enabled) return [];
  const grace = rule.thresholdDays ?? 0;
  const asOf = dayOnly(options.asOf);
  const candidates: AlertCandidate[] = [];

  for (const receivable of receivables) {
    if (receivable.dueDay === null || !receivable.amount.greaterThan(0)) continue;
    const dueDay = dayOnly(receivable.dueDay);
    const daysLate = daysBetween(asOf, dueDay);
    if (daysLate <= grace) continue;

    candidates.push({
      kind: "OVERDUE_INVOICE",
      fingerprint: overdueInvoiceFingerprint(receivable.source, receivable.id),
      inputs: {
        invoiceId: receivable.id,
        source: receivable.source,
        reference: receivable.label,
        clientName: receivable.clientName,
        currency: receivable.currency,
        outstanding: receivable.amount.toFixed(),
        dueDate: toDateOnlyString(dueDay),
        daysLate: String(daysLate),
        thresholdDays: String(grace),
      },
    });
  }

  return candidates;
}

export function evaluatePaymentDelayPattern(
  historyDelays: readonly number[],
  rule: AlertRuleConfig,
): AlertCandidate[] {
  if (!rule.enabled) return [];
  if (historyDelays.length < MIN_DELAY_HISTORY_SAMPLES) return [];
  const threshold = rule.thresholdDays ?? 15;

  const sum = historyDelays.reduce((total, delay) => total + delay, 0);
  const meanDelayDays = new Decimal(sum)
    .div(historyDelays.length)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
  if (meanDelayDays < threshold) return [];

  return [
    {
      kind: "PAYMENT_DELAY_PATTERN",
      fingerprint: paymentDelayPatternFingerprint(),
      inputs: {
        sampleCount: String(historyDelays.length),
        meanDelayDays: String(meanDelayDays),
        thresholdDays: String(threshold),
      },
    },
  ];
}

type ClientTotal = { clientKey: string; clientName: string | null; total: Decimal };

export function evaluateClientConcentration(
  receivables: readonly ForecastReceivable[],
  rule: AlertRuleConfig,
): AlertCandidate[] {
  if (!rule.enabled) return [];
  const threshold = rule.thresholdPercent ?? new Decimal(50);
  const byCurrency = new Map<string, Map<string, ClientTotal>>();

  for (const receivable of receivables) {
    if (receivable.clientKey === null || !receivable.amount.greaterThan(0)) continue;
    const currency = receivable.currency.toUpperCase();
    const groups = byCurrency.get(currency) ?? new Map<string, ClientTotal>();
    const existing = groups.get(receivable.clientKey);
    if (existing) {
      existing.total = existing.total.plus(receivable.amount);
      if (existing.clientName === null && receivable.clientName !== null) {
        existing.clientName = receivable.clientName;
      }
    } else {
      groups.set(receivable.clientKey, {
        clientKey: receivable.clientKey,
        clientName: receivable.clientName,
        total: receivable.amount,
      });
    }
    byCurrency.set(currency, groups);
  }

  const candidates: AlertCandidate[] = [];
  for (const currency of [...byCurrency.keys()].sort()) {
    const groups = [...byCurrency.get(currency)!.values()];
    if (groups.length < 2) continue;
    const totalOutstanding = groups.reduce(
      (total, group) => total.plus(group.total),
      new Decimal(0),
    );
    if (!totalOutstanding.greaterThan(0)) continue;

    groups.sort(
      (left, right) =>
        right.total.comparedTo(left.total) ||
        (left.clientName ?? "").localeCompare(right.clientName ?? "", "fr") ||
        left.clientKey.localeCompare(right.clientKey),
    );
    const largest = groups[0];
    const share = largest.total.div(totalOutstanding).mul(100);
    if (share.lessThan(threshold)) continue;

    candidates.push({
      kind: "CLIENT_CONCENTRATION",
      fingerprint: clientConcentrationFingerprint(currency, largest.clientKey),
      inputs: {
        currency,
        clientName: largest.clientName,
        sharePercent: share.toFixed(2),
        largestAmount: largest.total.toFixed(),
        totalOutstanding: totalOutstanding.toFixed(),
        clientCount: String(groups.length),
        thresholdPercent: threshold.toString(),
      },
    });
  }

  return candidates;
}

export function evaluateRunwayDeterioration(
  forecast: CashForecastResult,
  rule: AlertRuleConfig,
): AlertCandidate[] {
  if (!rule.enabled) return [];
  const threshold = rule.thresholdDays ?? 30;
  const candidates: AlertCandidate[] = [];

  for (const currency of forecast.currencies) {
    const base = currency.scenarios.find((scenario) => scenario.scenario === "BASE");
    if (!base) continue;
    const inflows = base.total.constatedInflow.plus(base.total.estimatedInflow);
    const outflows = base.total.estimatedOutflow;
    if (!outflows.greaterThan(0)) continue;

    const runwayDays = new Decimal(FORECAST_HORIZON_DAYS).mul(inflows).div(outflows);
    if (!runwayDays.lessThan(threshold)) continue;

    candidates.push({
      kind: "RUNWAY_DETERIORATION",
      fingerprint: runwayDeteriorationFingerprint(currency.currency),
      inputs: {
        currency: currency.currency,
        horizonDays: String(FORECAST_HORIZON_DAYS),
        inflows: inflows.toFixed(),
        outflows: outflows.toFixed(),
        runwayDays: runwayDays.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1),
        thresholdDays: String(threshold),
      },
    });
  }

  return candidates;
}

function monthsNeeded(asOf: Date, lastDay: Date): number {
  const startIndex = asOf.getUTCFullYear() * 12 + asOf.getUTCMonth();
  const endIndex = lastDay.getUTCFullYear() * 12 + lastDay.getUTCMonth();
  return endIndex - startIndex + 1;
}

export function evaluateUpcomingObligation(
  expenses: readonly BusinessExpenseRecord[],
  rule: AlertRuleConfig,
  options: { asOf: Date },
): AlertCandidate[] {
  if (!rule.enabled) return [];
  const lookahead = rule.thresholdDays ?? 14;
  const asOf = dayOnly(options.asOf);
  const lastDay = addDays(asOf, lookahead);

  const upcoming = upcomingBusinessExpenses(expenses, asOf, monthsNeeded(asOf, lastDay));
  const candidates: AlertCandidate[] = [];

  for (const { expense, date } of upcoming) {
    const dueDay = dayOnly(date);
    if (dueDay.getTime() > lastDay.getTime()) continue;
    const daysUntil = daysBetween(dueDay, asOf);
    const dueDate = toDateOnlyString(dueDay);

    candidates.push({
      kind: "UPCOMING_OBLIGATION",
      fingerprint: upcomingObligationFingerprint(expense.id, dueDate),
      inputs: {
        expenseId: expense.id,
        label: expense.label,
        kind: expense.kind,
        currency: expense.currency,
        amount: expense.amount.toFixed(),
        dueDate,
        daysUntil: String(daysUntil),
        thresholdDays: String(lookahead),
      },
    });
  }

  return candidates;
}
