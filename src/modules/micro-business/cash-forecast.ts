import Decimal from "decimal.js";
import { toDateOnlyString } from "@/lib/dates";
import { upcomingBusinessExpenses, type BusinessExpenseRecord } from "./expenses";

/**
 * Business cash forecast over 30/60/90 days (M16-04): pure functions, no I/O, no clock.
 *
 * Three scenarios share the same inputs; only two assumptions change:
 * - BEST: outstanding invoices are collected on their due day (0 extra days), accepted
 *   quotes are included, recurring expenses/obligations/reserves as scheduled.
 * - BASE: invoices are collected `baseDelayDays` after their due day, accepted quotes
 *   are included.
 * - WORST: invoices are collected `worstDelayDays` after their due day, accepted quotes
 *   are excluded.
 *
 * Work signed (accepted quotes, TTC) is expected at `issueDate + signedTermDays`; a
 * date already past is clamped to the as-of day in the first bucket and flagged late.
 * An outstanding invoice past its due day is also flagged late (overdue), even when a
 * delay assumption moves its modelled collection forward.
 *
 * Horizon: three non-overlapping 30-day buckets from the as-of day:
 * J0–J29 (offsets 0..29), J30–J59 (30..59), J60–J89 (60..89). Anything at offset 90 or
 * later is outside the horizon and reported separately, never silently dropped.
 *
 * Money is exact `Decimal`; currencies are never converted. No currency is invented
 * when there is no input. Receivables are CONSTATED (invoiced amounts due); accepted
 * quotes, recurring expenses, obligations and reserves are ESTIMATED.
 */

export const FORECAST_HORIZON_DAYS = 90;
export const FORECAST_BUCKET_DAYS = 30;
export const DEFAULT_SIGNED_TERM_DAYS = 30;
export const DEFAULT_BASE_DELAY_DAYS = 30;
export const DEFAULT_WORST_DELAY_DAYS = 60;
export const MIN_DELAY_HISTORY_SAMPLES = 3;
export const MAX_ASSUMPTION_DAYS = 365;

const DAY_MS = 86_400_000;

export const FORECAST_BUCKETS = [
  { key: "D0_29", label: "J0–J29" },
  { key: "D30_59", label: "J30–J59" },
  { key: "D60_89", label: "J60–J89" },
] as const;

export type ForecastBucketKey = (typeof FORECAST_BUCKETS)[number]["key"];

export const FORECAST_SCENARIOS = ["BEST", "BASE", "WORST"] as const;
export type ForecastScenario = (typeof FORECAST_SCENARIOS)[number];

export const FORECAST_SCENARIO_LABELS: Record<ForecastScenario, string> = {
  BEST: "Meilleur",
  BASE: "Base",
  WORST: "Pire",
};

export type ForecastReceivableSource = "MANUAL" | "IMPORTED";

export type ForecastReceivable = {
  id: string;
  source: ForecastReceivableSource;
  label: string;
  /** Outstanding amount, strictly positive, exact decimal. */
  amount: Decimal;
  currency: string;
  /** Calendar day at UTC midnight; `null` when the provider gave no due date. */
  dueDay: Date | null;
  /** Stable client identity for concentration alerts; `null` when unknown. */
  clientKey: string | null;
  /** Client display name; `null` when unknown. */
  clientName: string | null;
};

export type ForecastSignedQuote = {
  id: string;
  label: string;
  /** Accepted quote total TTC, strictly positive. */
  amount: Decimal;
  currency: string;
  /** Quote issue day, calendar day at UTC midnight. */
  issueDay: Date;
};

export type ForecastUnplacedReceivable = {
  id: string;
  source: ForecastReceivableSource;
  label: string;
  amount: Decimal;
  currency: string;
};

export type ForecastAssumptionOverrides = {
  signedTermDays: number | null;
  baseDelayDays: number | null;
  worstDelayDays: number | null;
};

export const NO_ASSUMPTION_OVERRIDES: ForecastAssumptionOverrides = {
  signedTermDays: null,
  baseDelayDays: null,
  worstDelayDays: null,
};

export type DelaySource = "configured" | "history" | "default";

export type DelayHistorySummary = {
  sampleCount: number;
  /** Rounded half-up mean of observed non-negative delays; `null` without samples. */
  meanDelayDays: number | null;
  maxDelayDays: number | null;
  /** True when at least MIN_DELAY_HISTORY_SAMPLES manual invoices are settled. */
  sufficient: boolean;
};

export type ResolvedForecastAssumptions = {
  signedTermDays: number;
  baseDelayDays: number;
  baseDelaySource: DelaySource;
  worstDelayDays: number;
  worstDelaySource: DelaySource;
  history: DelayHistorySummary;
};

export type ForecastCategory =
  | "RECEIVABLE_MANUAL"
  | "RECEIVABLE_IMPORTED"
  | "SIGNED_WORK"
  | "EXPENSE"
  | "OBLIGATION"
  | "RESERVE";

export type ForecastActuality = "CONSTATED" | "ESTIMATED";
export type ForecastDirection = "INFLOW" | "OUTFLOW";

export type ForecastLine = {
  id: string;
  label: string;
  category: ForecastCategory;
  actuality: ForecastActuality;
  direction: ForecastDirection;
  amount: Decimal;
  currency: string;
  /** Expected calendar day in this scenario, clamped to the as-of day when past. */
  expectedDay: Date;
  /** `null` when the expected day is at offset 90 or later (out of horizon). */
  bucket: ForecastBucketKey | null;
  /** Invoice past its due day, or signed work whose expected day is already past. */
  late: boolean;
};

export type ForecastBucketTotals = {
  bucket: ForecastBucketKey;
  label: string;
  constatedInflow: Decimal;
  estimatedInflow: Decimal;
  estimatedOutflow: Decimal;
  net: Decimal;
};

export type ForecastBeyondHorizon = {
  count: number;
  constatedInflow: Decimal;
  estimatedInflow: Decimal;
  estimatedOutflow: Decimal;
};

export type ForecastScenarioTotal = {
  constatedInflow: Decimal;
  estimatedInflow: Decimal;
  estimatedOutflow: Decimal;
  net: Decimal;
  beyondHorizon: ForecastBeyondHorizon;
};

export type ScenarioForecast = {
  scenario: ForecastScenario;
  buckets: ForecastBucketTotals[];
  total: ForecastScenarioTotal;
  /** Every item in this scenario, within the horizon and beyond it (bucket null). */
  lines: ForecastLine[];
};

export type CurrencyForecast = {
  currency: string;
  hasReceivables: boolean;
  hasSignedWork: boolean;
  hasExpenses: boolean;
  scenarios: ScenarioForecast[];
};

export type CashForecastData = {
  asOf: Date;
  receivables: readonly ForecastReceivable[];
  signedQuotes: readonly ForecastSignedQuote[];
  businessExpenses: readonly BusinessExpenseRecord[];
  /** Observed non-negative payment delays (days) of settled manual invoices. */
  historyDelays: readonly number[];
};

export type CashForecastResult = {
  asOf: Date;
  assumptions: ResolvedForecastAssumptions;
  currencies: CurrencyForecast[];
  unplaced: ForecastUnplacedReceivable[];
  flags: {
    manualReceivables: boolean;
    importedReceivables: boolean;
    signedQuotes: boolean;
  };
};

function validateDays(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_ASSUMPTION_DAYS) {
    throw new RangeError(`Invalid ${name}: ${value}`);
  }
}

function validateHistory(delays: readonly number[]): void {
  for (const delay of delays) {
    if (!Number.isInteger(delay) || delay < 0) {
      throw new RangeError(`Invalid payment delay: ${delay}`);
    }
  }
}

function dayMs(value: Date): number {
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}

function dayOnly(value: Date): Date {
  return new Date(dayMs(value));
}

export function addDays(day: Date, days: number): Date {
  return new Date(dayMs(day) + days * DAY_MS);
}

export function daysBetween(later: Date, earlier: Date): number {
  return Math.round((dayMs(later) - dayMs(earlier)) / DAY_MS);
}

/** Resolves the assumptions from (optional) URL overrides and observed delays. */
export function resolveForecastAssumptions(
  overrides: Partial<ForecastAssumptionOverrides> = {},
  delays: readonly number[] = [],
): ResolvedForecastAssumptions {
  validateHistory(delays);

  const signedTermDays = overrides.signedTermDays ?? DEFAULT_SIGNED_TERM_DAYS;
  validateDays("signedTermDays", signedTermDays);
  if (overrides.baseDelayDays !== null && overrides.baseDelayDays !== undefined) {
    validateDays("baseDelayDays", overrides.baseDelayDays);
  }
  if (overrides.worstDelayDays !== null && overrides.worstDelayDays !== undefined) {
    validateDays("worstDelayDays", overrides.worstDelayDays);
  }

  const sampleCount = delays.length;
  const meanDelayDays =
    sampleCount === 0
      ? null
      : new Decimal(delays.reduce((sum, delay) => sum + delay, 0))
          .div(sampleCount)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
          .toNumber();
  const maxDelayDays = sampleCount === 0 ? null : Math.max(...delays);
  const sufficient = sampleCount >= MIN_DELAY_HISTORY_SAMPLES;

  const baseOverride = overrides.baseDelayDays ?? null;
  const worstOverride = overrides.worstDelayDays ?? null;

  const baseDelayDays =
    baseOverride ??
    (sufficient && meanDelayDays !== null ? meanDelayDays : DEFAULT_BASE_DELAY_DAYS);
  const baseDelaySource: DelaySource =
    baseOverride !== null ? "configured" : sufficient ? "history" : "default";

  let worstDelayDays =
    worstOverride ??
    (sufficient && maxDelayDays !== null ? maxDelayDays : DEFAULT_WORST_DELAY_DAYS);
  let worstDelaySource: DelaySource =
    worstOverride !== null ? "configured" : sufficient ? "history" : "default";
  if (worstDelayDays < baseDelayDays) {
    worstDelayDays = baseDelayDays;
    worstDelaySource = baseDelaySource;
  }

  return {
    signedTermDays,
    baseDelayDays,
    baseDelaySource,
    worstDelayDays,
    worstDelaySource,
    history: { sampleCount, meanDelayDays, maxDelayDays, sufficient },
  };
}

export type ForecastParamName = "term" | "base" | "worst";

export type ParsedForecastParams = {
  overrides: ForecastAssumptionOverrides;
  ignored: ForecastParamName[];
};

function parseDaysParam(value: string | null | undefined): number | null | undefined {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return undefined;
  const days = Number(trimmed);
  return days >= 0 && days <= MAX_ASSUMPTION_DAYS ? days : undefined;
}

/**
 * Parses the URL assumptions (`term`, `base`, `worst`). Absent parameters stay null
 * (resolved from history/defaults); malformed values are ignored and reported. A worst
 * delay below the configured base delay is ignored rather than inverting the scenarios.
 */
export function parseForecastParams(raw: {
  term?: string | null;
  base?: string | null;
  worst?: string | null;
}): ParsedForecastParams {
  const ignored: ForecastParamName[] = [];
  const term = parseDaysParam(raw.term);
  const base = parseDaysParam(raw.base);
  const worst = parseDaysParam(raw.worst);

  if (term === undefined) ignored.push("term");
  if (base === undefined) ignored.push("base");
  if (worst === undefined) ignored.push("worst");

  const baseValue = base === undefined ? null : base;
  let worstValue = worst === undefined ? null : worst;
  if (baseValue !== null && worstValue !== null && worstValue < baseValue) {
    ignored.push("worst");
    worstValue = null;
  }

  return {
    overrides: {
      signedTermDays: term === undefined ? null : term,
      baseDelayDays: baseValue,
      worstDelayDays: worstValue,
    },
    ignored,
  };
}

function bucketForOffset(offset: number): ForecastBucketKey | null {
  if (offset < 0) return FORECAST_BUCKETS[0].key;
  if (offset >= FORECAST_HORIZON_DAYS) return null;
  const index = Math.floor(offset / FORECAST_BUCKET_DAYS);
  return FORECAST_BUCKETS[index].key;
}

function emptyTotals() {
  return {
    constatedInflow: new Decimal(0),
    estimatedInflow: new Decimal(0),
    estimatedOutflow: new Decimal(0),
  };
}

function netOf(totals: {
  constatedInflow: Decimal;
  estimatedInflow: Decimal;
  estimatedOutflow: Decimal;
}): Decimal {
  return totals.constatedInflow.plus(totals.estimatedInflow).minus(totals.estimatedOutflow);
}

function expenseCategory(kind: BusinessExpenseRecord["kind"]): ForecastCategory {
  switch (kind) {
    case "EXPENSE":
      return "EXPENSE";
    case "OBLIGATION":
      return "OBLIGATION";
    case "RESERVE":
      return "RESERVE";
  }
}

function monthsNeeded(asOf: Date, lastDay: Date): number {
  const startIndex = asOf.getUTCFullYear() * 12 + asOf.getUTCMonth();
  const endIndex = lastDay.getUTCFullYear() * 12 + lastDay.getUTCMonth();
  return endIndex - startIndex + 1;
}

export function computeCashForecast(
  data: CashForecastData,
  overrides: Partial<ForecastAssumptionOverrides> = {},
): CashForecastResult {
  const asOf = dayOnly(data.asOf);
  const assumptions = resolveForecastAssumptions(overrides, data.historyDelays);

  const receivableLines = (currency: string, delayDays: number): ForecastLine[] =>
    data.receivables
      .filter((receivable) => receivable.dueDay !== null && receivable.currency.toUpperCase() === currency)
      .map((receivable) => {
        const dueDay = dayOnly(receivable.dueDay as Date);
        const originalExpected = addDays(dueDay, delayDays);
        const expectedDay = originalExpected < asOf ? asOf : originalExpected;
        const offset = daysBetween(expectedDay, asOf);
        return {
          id: receivable.id,
          label: receivable.label,
          category:
            receivable.source === "MANUAL"
              ? ("RECEIVABLE_MANUAL" as const)
              : ("RECEIVABLE_IMPORTED" as const),
          actuality: "CONSTATED" as const,
          direction: "INFLOW" as const,
          amount: receivable.amount,
          currency: receivable.currency.toUpperCase(),
          expectedDay,
          bucket: bucketForOffset(offset),
          late: dueDay < asOf,
        };
      });

  const signedWorkLines = (currency: string): ForecastLine[] =>
    data.signedQuotes
      .filter((quote) => quote.currency.toUpperCase() === currency)
      .map((quote) => {
        const originalExpected = addDays(dayOnly(quote.issueDay), assumptions.signedTermDays);
        const expectedDay = originalExpected < asOf ? asOf : originalExpected;
        const offset = daysBetween(expectedDay, asOf);
        return {
          id: quote.id,
          label: quote.label,
          category: "SIGNED_WORK" as const,
          actuality: "ESTIMATED" as const,
          direction: "INFLOW" as const,
          amount: quote.amount,
          currency: quote.currency.toUpperCase(),
          expectedDay,
          bucket: bucketForOffset(offset),
          late: originalExpected < asOf,
        };
      });

  const lastHorizonMonthDay = addDays(asOf, FORECAST_HORIZON_DAYS - 1);
  const upcoming = upcomingBusinessExpenses(
    data.businessExpenses,
    asOf,
    monthsNeeded(asOf, lastHorizonMonthDay),
  );
  const expenseLines = (currency: string): ForecastLine[] =>
    upcoming
      .filter(({ expense }) => expense.currency.toUpperCase() === currency)
      .map(({ expense, date }) => {
        const expectedDay = dayOnly(date);
        const offset = daysBetween(expectedDay, asOf);
        return {
          id: `${expense.id}:${toDateOnlyString(expectedDay)}`,
          label: expense.label,
          category: expenseCategory(expense.kind),
          actuality: "ESTIMATED" as const,
          direction: "OUTFLOW" as const,
          amount: expense.amount,
          currency: expense.currency.toUpperCase(),
          expectedDay,
          bucket: bucketForOffset(offset),
          late: false,
        };
      });

  const currenciesWithLines = new Set<string>();
  for (const receivable of data.receivables) {
    if (receivable.dueDay !== null) currenciesWithLines.add(receivable.currency.toUpperCase());
  }
  for (const quote of data.signedQuotes) currenciesWithLines.add(quote.currency.toUpperCase());
  for (const { expense } of upcoming) currenciesWithLines.add(expense.currency.toUpperCase());

  const currencies = [...currenciesWithLines].sort().map((currency): CurrencyForecast => {
    const signed = signedWorkLines(currency);
    const expenses = expenseLines(currency);
    const hasReceivables = data.receivables.some(
      (item) => item.currency.toUpperCase() === currency,
    );
    const hasSignedWork = data.signedQuotes.some(
      (item) => item.currency.toUpperCase() === currency,
    );
    const hasExpenses = expenses.length > 0 || upcoming.some(
      ({ expense }) => expense.currency.toUpperCase() === currency,
    );

    const scenarios = FORECAST_SCENARIOS.map((scenario): ScenarioForecast => {
      const delayDays =
        scenario === "BEST"
          ? 0
          : scenario === "BASE"
            ? assumptions.baseDelayDays
            : assumptions.worstDelayDays;
      const lines: ForecastLine[] = [
        ...receivableLines(currency, delayDays),
        ...(scenario === "WORST" ? [] : signed),
        ...expenses,
      ].sort(
        (left, right) =>
          left.expectedDay.getTime() - right.expectedDay.getTime() ||
          left.label.localeCompare(right.label, "fr") ||
          left.id.localeCompare(right.id),
      );

      const buckets = FORECAST_BUCKETS.map((bucket) => ({
        bucket: bucket.key,
        label: bucket.label,
        ...emptyTotals(),
      }));
      const total = { ...emptyTotals(), beyondHorizon: { count: 0, ...emptyTotals() } };

      for (const line of lines) {
        if (line.bucket === null) {
          if (line.actuality === "CONSTATED") {
            total.beyondHorizon.constatedInflow = total.beyondHorizon.constatedInflow.plus(line.amount);
          } else if (line.direction === "INFLOW") {
            total.beyondHorizon.estimatedInflow = total.beyondHorizon.estimatedInflow.plus(line.amount);
          } else {
            total.beyondHorizon.estimatedOutflow = total.beyondHorizon.estimatedOutflow.plus(line.amount);
          }
          total.beyondHorizon.count += 1;
          continue;
        }
        const bucket = buckets.find((candidate) => candidate.bucket === line.bucket)!;
        if (line.actuality === "CONSTATED") {
          bucket.constatedInflow = bucket.constatedInflow.plus(line.amount);
        } else if (line.direction === "INFLOW") {
          bucket.estimatedInflow = bucket.estimatedInflow.plus(line.amount);
        } else {
          bucket.estimatedOutflow = bucket.estimatedOutflow.plus(line.amount);
        }
      }

      for (const bucket of buckets) {
        for (const field of ["constatedInflow", "estimatedInflow", "estimatedOutflow"] as const) {
          total[field] = total[field].plus(bucket[field]);
        }
      }

      return {
        scenario,
        buckets: buckets.map((bucket) => ({
          ...bucket,
          net: netOf(bucket),
        })),
        total: {
          constatedInflow: total.constatedInflow,
          estimatedInflow: total.estimatedInflow,
          estimatedOutflow: total.estimatedOutflow,
          net: netOf(total),
          beyondHorizon: total.beyondHorizon,
        },
        lines,
      };
    });

    return { currency, hasReceivables, hasSignedWork, hasExpenses, scenarios };
  });

  const unplaced: ForecastUnplacedReceivable[] = data.receivables
    .filter((receivable) => receivable.dueDay === null)
    .map((receivable) => ({
      id: receivable.id,
      source: receivable.source,
      label: receivable.label,
      amount: receivable.amount,
      currency: receivable.currency.toUpperCase(),
    }))
    .sort(
      (left, right) =>
        left.currency.localeCompare(right.currency) ||
        left.label.localeCompare(right.label, "fr") ||
        left.id.localeCompare(right.id),
    );

  return {
    asOf,
    assumptions,
    currencies,
    unplaced,
    flags: {
      manualReceivables: data.receivables.some((item) => item.source === "MANUAL"),
      importedReceivables: data.receivables.some((item) => item.source === "IMPORTED"),
      signedQuotes: data.signedQuotes.length > 0,
    },
  };
}

/** Labels of the scenario levers, shown next to the numbers. */
export const SCENARIO_DESCRIPTIONS: Record<ForecastScenario, string> = {
  BEST: "Factures encaissées à l'échéance (aucun retard), travail signé inclus.",
  BASE: "Factures décalées du délai de base, travail signé inclus.",
  WORST: "Factures décalées du délai le plus défavorable, travail signé exclu.",
};
