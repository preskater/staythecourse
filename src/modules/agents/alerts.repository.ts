import Decimal from "decimal.js";
import {
  DEFAULT_TIME_ZONE,
  dateOnlyInTimeZone,
  isValidTimeZone,
  parseMonthKey,
  toDateOnlyString,
} from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import { classifyLedgerEntry } from "@/modules/integrations/engineering";
import { MAX_METRIC_RUNS } from "./metrics";

/**
 * Reads for the agent margin-risk alerts (M15-06), all workspace-scoped and bounded.
 * Every function returns `null` when its read hit the bound, so the rule stays quiet
 * rather than accusing on partial data.
 *
 * Months are calendar months of the workspace time zone for instants (signal and run
 * creation), and calendar months of the operation date (`periodStart`) for ledger
 * costs, like the AI budgets.
 */

/** Upper bound of signals read for the rework rule. */
export const MAX_ALERT_SIGNALS = 5000;
/** Upper bound of ledger entries read for the AI cost rule. */
export const MAX_ALERT_LEDGER_ROWS = 10_000;

const DAY_MS = 86_400_000;
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

function monthKeyOfDay(day: Date): string {
  return toDateOnlyString(day).slice(0, 7);
}

function shiftMonthKey(monthKey: string, delta: number): string {
  const { year, month } = parseMonthKey(monthKey);
  const index = year * 12 + (month - 1) + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

function utcMonthStart(monthKey: string): Date {
  const { year, month } = parseMonthKey(monthKey);
  return new Date(Date.UTC(year, month - 1, 1));
}

function daysInMonth(monthKey: string): number {
  const { year, month } = parseMonthKey(monthKey);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Like-for-like comparison windows: the current month from its first day through the
 * as-of day, and the previous month from its first day through the same elapsed day
 * (capped at the previous month's last day).
 */
function comparisonDayLimits(asOf: Date, previousMonthKey: string): { current: number; previous: number } {
  const day = asOf.getUTCDate();
  return { current: day, previous: Math.min(day, daysInMonth(previousMonthKey)) };
}

function withinComparisonDays(
  key: string,
  dayOfMonth: number,
  monthKey: string,
  previousMonthKey: string,
  limits: { current: number; previous: number },
): boolean {
  return (
    (key === monthKey && dayOfMonth <= limits.current) ||
    (key === previousMonthKey && dayOfMonth <= limits.previous)
  );
}

/** Robust to placeholder arguments: falls back to today in the default time zone. */
function resolveWindow(options: unknown): {
  asOf: Date;
  timeZone: string;
  monthKey: string;
  previousMonthKey: string;
} {
  const record =
    options && typeof options === "object" ? (options as Record<string, unknown>) : {};
  const asOf = record.asOf instanceof Date ? record.asOf : new Date();
  const timeZone =
    typeof record.timeZone === "string" && isValidTimeZone(record.timeZone)
      ? record.timeZone
      : DEFAULT_TIME_ZONE;
  const monthKey = monthKeyOfDay(asOf);
  const previousMonthKey =
    typeof record.previousMonthKey === "string" &&
    MONTH_KEY.test(record.previousMonthKey) &&
    record.previousMonthKey <= monthKey
      ? record.previousMonthKey
      : shiftMonthKey(monthKey, -1);
  return { asOf, timeZone, monthKey, previousMonthKey };
}

/** The instants range covering the previous and current calendar months (with margin). */
function instantRange(monthKey: string, previousMonthKey: string): { gte: Date; lt: Date } {
  return {
    gte: new Date(utcMonthStart(previousMonthKey).getTime() - 2 * DAY_MS),
    lt: new Date(utcMonthStart(shiftMonthKey(monthKey, 1)).getTime() + 2 * DAY_MS),
  };
}

/** Distinct REVERT/DEFECT/ROLLBACK signals per month; `null` when the read was cut. */
export async function readReworkSignalCounts(
  workspaceId: string,
  options: { asOf?: Date; timeZone?: string } = {},
): Promise<{ current: number; previous: number } | null> {
  const { asOf, timeZone, monthKey, previousMonthKey } = resolveWindow(options);
  const limits = comparisonDayLimits(asOf, previousMonthKey);
  const rows = await getPrisma().agentRunSignal.findMany({
    where: {
      run: { workspaceId },
      createdAt: instantRange(monthKey, previousMonthKey),
    },
    select: { kind: true, url: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: MAX_ALERT_SIGNALS + 1,
  });

  if (rows.length > MAX_ALERT_SIGNALS) return null;

  const keys: Record<string, Set<string>> = {
    [monthKey]: new Set<string>(),
    [previousMonthKey]: new Set<string>(),
  };
  for (const row of rows) {
    const day = dateOnlyInTimeZone(row.createdAt, timeZone);
    const key = monthKeyOfDay(day);
    if (!withinComparisonDays(key, day.getUTCDate(), monthKey, previousMonthKey, limits)) continue;
    keys[key]?.add(`${row.kind}\u0000${row.url}`);
  }

  return { current: keys[monthKey].size, previous: keys[previousMonthKey].size };
}

export type AiCostByMonthRow = {
  currency: string;
  currentCost: Decimal;
  previousCost: Decimal;
};

/** AI-classified ledger cost per currency for the previous and current month. */
export async function readAiCostByMonth(
  workspaceId: string,
  options: { asOf?: Date; previousMonthKey?: string } = {},
): Promise<AiCostByMonthRow[] | null> {
  const { asOf, monthKey, previousMonthKey } = resolveWindow(options);
  const limits = comparisonDayLimits(asOf, previousMonthKey);
  const rows = await getPrisma().costEntry.findMany({
    where: {
      workspaceId,
      periodStart: { gte: utcMonthStart(previousMonthKey), lte: asOf },
    },
    select: {
      amount: true,
      currency: true,
      periodStart: true,
      tags: true,
      sourceProvider: true,
      importKey: true,
    },
    orderBy: [{ periodStart: "asc" }, { id: "asc" }],
    take: MAX_ALERT_LEDGER_ROWS + 1,
  });

  if (rows.length > MAX_ALERT_LEDGER_ROWS) return null;

  const totals = new Map<string, { current: Decimal; previous: Decimal }>();
  for (const row of rows) {
    const category = classifyLedgerEntry({
      tags: row.tags,
      sourceProvider: row.sourceProvider,
      importKey: row.importKey,
    });
    if (category !== "ai") continue;

    const key = monthKeyOfDay(row.periodStart);
    if (!withinComparisonDays(key, row.periodStart.getUTCDate(), monthKey, previousMonthKey, limits)) {
      continue;
    }

    const currency = row.currency.trim();
    const entry = totals.get(currency) ?? {
      current: new Decimal(0),
      previous: new Decimal(0),
    };
    const amount = new Decimal(row.amount.toString());
    if (key === monthKey) entry.current = entry.current.plus(amount);
    else entry.previous = entry.previous.plus(amount);
    totals.set(currency, entry);
  }

  return [...totals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, entry]) => ({
      currency,
      currentCost: entry.current,
      previousCost: entry.previous,
    }));
}

export type AcceptanceCounts = { accepted: number; known: number };

/** Known-outcome run counts (accepted and total non-unknown) per month. */
export async function readAcceptanceByMonth(
  workspaceId: string,
  options: { asOf?: Date; timeZone?: string } = {},
): Promise<{ current: AcceptanceCounts; previous: AcceptanceCounts } | null> {
  const { asOf, timeZone, monthKey, previousMonthKey } = resolveWindow(options);
  const limits = comparisonDayLimits(asOf, previousMonthKey);
  const rows = await getPrisma().agentRun.findMany({
    where: {
      workspaceId,
      createdAt: instantRange(monthKey, previousMonthKey),
    },
    select: { outcome: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: MAX_METRIC_RUNS + 1,
  });

  if (rows.length > MAX_METRIC_RUNS) return null;

  const counts: Record<string, AcceptanceCounts> = {
    [monthKey]: { accepted: 0, known: 0 },
    [previousMonthKey]: { accepted: 0, known: 0 },
  };
  for (const row of rows) {
    if (row.outcome === "UNKNOWN") continue;
    const day = dateOnlyInTimeZone(row.createdAt, timeZone);
    const key = monthKeyOfDay(day);
    if (!withinComparisonDays(key, day.getUTCDate(), monthKey, previousMonthKey, limits)) continue;
    const bucket = counts[key];
    if (!bucket) continue;
    bucket.known += 1;
    if (row.outcome === "ACCEPTED") bucket.accepted += 1;
  }

  return { current: counts[monthKey], previous: counts[previousMonthKey] };
}
