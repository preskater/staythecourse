import Decimal from "decimal.js";
import {
  formatMonthLabel,
  monthKeysFrom,
  monthRange,
  parseMonthKey,
  shiftMonthKey,
  toDateOnlyString,
} from "@/lib/dates";
import type { Currency } from "@/lib/money";
import type { TransactionType } from "@/modules/budget/domain";
import { computeMonthlyTotals } from "@/modules/budget/totals";
import type { LoanSummary } from "./domain";
import { loanScheduleFor } from "./reimbursement";

/**
 * Loan affordability assessment (M21-05).
 *
 * Pure computation fed by a server assembly (`affordability-service.ts`). Every input
 * is per currency and currencies are never summed or converted.
 *
 * Documented rules:
 *
 * - **Window.** The last 3 complete calendar months before the current owner month
 *   (the current month is never used). Months are the values in `YYYY-MM`.
 * - **Income and real expenses** reuse the budget totals definition
 *   (`computeMonthlyTotals`: INCOME rows count even when negative corrections reduce
 *   them; EXPENSE rows count with reimbursements reducing them; a single-leg TRANSFER
 *   counts by its sign). Two deliberate differences from the budget totals: rows with
 *   a `transferGroupId` (paired internal transfers) are excluded, and transactions
 *   linked to a loan (`LoanPayment`, #163) are excluded by the caller so debt service
 *   is not counted twice. Property cashflows are never read: a cashflow linked to a
 *   transaction is counted once through that transaction.
 * - **Completeness.** Each of the 3 months must contain at least one qualifying
 *   income row and at least one qualifying expense row; a month without data is
 *   unknown, never zero. Income must be strictly positive on average. Missing months
 *   and negative/non-positive income produce `INSUFFICIENT_DATA` with the exact items.
 * - **Existing debt service.** Each non-archived loan in the assessed currency
 *   contributes the schedule period due in the current owner month (interest +
 *   principal + insurance, so deferred months use their actual lower instalment); no
 *   period that month means 0 (loan not started or schedule ended). A recorded
 *   snapshot balance of zero means settled (recorded 0). When no schedule is usable
 *   (for example a migrated property loan without a first due date), a bank-stated
 *   `recordedPaymentAmount` + `recordedInsuranceAmount` contributes as recorded —
 *   never claimed to be derived from a schedule; without those recorded values the
 *   contribution is unknown (`INSUFFICIENT_DATA`), never zero. Loans in another
 *   currency are excluded and disclosed, never converted.
 * - **New instalment.** Payment + insurance from the simulation schedule (#162).
 * - **Verdict.** Debt ratio = (existing debt service + new instalment) / income × 100,
 *   kept exact internally; remaining to live = income − real expenses − existing debt
 *   service − new instalment.
 *   - `ACCEPTABLE`: ratio ≤ 35 % and remaining ≥ 1 000,00 € (both inclusive);
 *   - `TIGHT`: ratio ≤ 35 % and 0 ≤ remaining < 1 000,00 €;
 *   - `RISKY`: ratio > 35 % or remaining < 0;
 *   - `INSUFFICIENT_DATA`: any required input is missing, or the currency has no
 *     documented remaining-to-live floor (only EUR has one; other currencies report
 *     the comparison as unavailable).
 * - **Sources.** `RECORDED` (recorded budget transactions / settled snapshot),
 *   `DERIVED` (engine schedule or average) or `UNKNOWN` (missing data).
 */

export const AFFORDABILITY_MONTH_COUNT = 3;
export const MAX_DEBT_RATIO_PERCENT = new Decimal("35");
export const MIN_REMAINING_TO_LIVE = new Decimal("1000.00");
export const REMAINING_TO_LIVE_CURRENCY: Currency = "EUR";

export const AFFORDABILITY_VERDICTS = [
  "ACCEPTABLE",
  "TIGHT",
  "RISKY",
  "INSUFFICIENT_DATA",
] as const;

export type AffordabilityVerdict = (typeof AFFORDABILITY_VERDICTS)[number];

export const AFFORDABILITY_SOURCES = ["RECORDED", "DERIVED", "UNKNOWN"] as const;
export type AffordabilitySource = (typeof AFFORDABILITY_SOURCES)[number];

export type AffordabilityWindow = {
  keys: string[];
  /** Inclusive lower bound (start of the first month). */
  from: Date;
  /** Exclusive upper bound (start of the current, incomplete month). */
  to: Date;
};

/** The last three complete calendar months before `currentMonthKey`. */
export function affordabilityMonthWindow(currentMonthKey: string): AffordabilityWindow {
  parseMonthKey(currentMonthKey);
  const keys = monthKeysFrom(
    shiftMonthKey(currentMonthKey, -AFFORDABILITY_MONTH_COUNT),
    AFFORDABILITY_MONTH_COUNT,
  );
  const first = parseMonthKey(keys[0]);
  const current = parseMonthKey(currentMonthKey);

  return {
    keys,
    from: monthRange(first.year, first.month).start,
    to: monthRange(current.year, current.month).start,
  };
}

export type AffordabilityTransaction = {
  type: TransactionType;
  /** Signed amount: an outflow is negative. */
  amount: Decimal;
  currency: Currency;
  operationDate: Date;
  transferGroupId: string | null;
};

export type AffordabilityMonth = {
  key: string;
  /** Same definition as the budget totals, paired transfers excluded. */
  income: Decimal;
  /** Positive magnitude, same definition as the budget totals. */
  expenses: Decimal;
  /** Qualifying rows that contributed to income (0 = no income data for the month). */
  incomeRowCount: number;
  /** Qualifying rows that contributed to expenses (0 = no expense data for the month). */
  expenseRowCount: number;
};

/**
 * Aggregates transactions into the requested months.
 *
 * Throws when a transaction is in another currency (callers group by currency first)
 * and ignores rows outside the requested months. Paired internal transfers are
 * excluded defensively here as well as in the query.
 */
export function buildAffordabilityMonths(input: {
  keys: readonly string[];
  currency: Currency;
  transactions: readonly AffordabilityTransaction[];
}): AffordabilityMonth[] {
  const buckets = new Map<string, AffordabilityTransaction[]>();
  for (const key of input.keys) {
    parseMonthKey(key);
    buckets.set(key, []);
  }

  for (const transaction of input.transactions) {
    if (transaction.currency !== input.currency) {
      throw new Error(
        `Cannot mix ${transaction.currency} and ${input.currency} in an affordability assessment: filter by currency first.`,
      );
    }
    if (transaction.transferGroupId !== null) {
      continue;
    }
    const key = toDateOnlyString(transaction.operationDate).slice(0, 7);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(transaction);
    }
  }

  return input.keys.map((key) => {
    const rows = buckets.get(key) ?? [];
    const totals = computeMonthlyTotals(rows, { currency: input.currency });
    const incomeRowCount = rows.filter(
      (row) =>
        row.type === "INCOME" || (row.type === "TRANSFER" && row.amount.greaterThan(0)),
    ).length;
    const expenseRowCount = rows.filter(
      (row) => row.type === "EXPENSE" || (row.type === "TRANSFER" && row.amount.isNegative()),
    ).length;

    return {
      key,
      income: totals.income,
      expenses: totals.expenses,
      incomeRowCount,
      expenseRowCount,
    };
  });
}

export type LoanDebtServiceResult =
  | {
      loanId: string;
      label: string;
      status: "KNOWN";
      monthlyCost: Decimal;
      source: AffordabilitySource;
    }
  | {
      loanId: string;
      label: string;
      status: "UNKNOWN";
      missing: string[];
    };

/**
 * One loan's monthly debt service for the current month.
 *
 * A recorded zero snapshot balance means settled (recorded 0). Otherwise the
 * schedule period whose due date falls in `currentMonthKey` is used; no period that
 * month means the loan does not pay this month (0). When the schedule is not usable
 * but the loan carries recorded payment/insurance amounts (a legacy property loan),
 * those are summed as recorded. Missing or invalid terms without recorded values make
 * the contribution unknown, never zero.
 */
export function loanDebtServiceForMonth(
  loan: LoanSummary,
  currentMonthKey: string,
): LoanDebtServiceResult {
  parseMonthKey(currentMonthKey);

  if (loan.outstandingBalance !== null && loan.outstandingBalance.isZero()) {
    return {
      loanId: loan.id,
      label: loan.label,
      status: "KNOWN",
      monthlyCost: new Decimal(0),
      source: "RECORDED",
    };
  }

  const schedule = loanScheduleFor(loan);
  if (schedule.ok) {
    const period = schedule.schedule.periods.find(
      (entry) => toDateOnlyString(entry.dueDate).slice(0, 7) === currentMonthKey,
    );

    return {
      loanId: loan.id,
      label: loan.label,
      status: "KNOWN",
      monthlyCost: period?.totalPayment ?? new Decimal(0),
      source: "DERIVED",
    };
  }

  if (loan.recordedPaymentAmount !== null || loan.recordedInsuranceAmount !== null) {
    return {
      loanId: loan.id,
      label: loan.label,
      status: "KNOWN",
      monthlyCost: (loan.recordedPaymentAmount ?? new Decimal(0)).plus(
        loan.recordedInsuranceAmount ?? new Decimal(0),
      ),
      source: "RECORDED",
    };
  }

  return {
    loanId: loan.id,
    label: loan.label,
    status: "UNKNOWN",
    missing: schedule.reason === "MISSING_TERMS" ? schedule.missing : [schedule.message],
  };
}

export type AffordabilityInputValue = {
  value: Decimal | null;
  source: AffordabilitySource;
};

export type AffordabilityInputs = {
  income: AffordabilityInputValue;
  realExpenses: AffordabilityInputValue;
  existingDebtService: AffordabilityInputValue;
  newInstalment: AffordabilityInputValue;
};

export type AffordabilityThresholds = {
  maxDebtRatioPercent: Decimal;
  minRemainingToLive: Decimal;
  minRemainingToLiveCurrency: Currency;
  remainingFloorApplicable: boolean;
};

export type AffordabilityResult = {
  verdict: AffordabilityVerdict;
  currency: Currency;
  /** Exact percentage; rounded only for display by the wire contract. */
  debtRatioPercent: Decimal | null;
  remainingToLive: Decimal | null;
  inputs: AffordabilityInputs;
  months: AffordabilityMonth[];
  window: { startKey: string; endKey: string };
  thresholds: AffordabilityThresholds;
  missing: string[];
  assumptions: string[];
};

function monthLabel(key: string): string {
  const { year, month } = parseMonthKey(key);
  return formatMonthLabel(year, month);
}

function average(values: readonly Decimal[]): Decimal {
  return values
    .reduce((total, value) => total.plus(value), new Decimal(0))
    .dividedBy(AFFORDABILITY_MONTH_COUNT);
}

/**
 * The affordability verdict and every input it rests on.
 *
 * `months` must hold the three complete months, oldest first. Missing data never
 * becomes a zero: each gap is listed in `missing`, and the verdict is then
 * `INSUFFICIENT_DATA`.
 */
export function assessLoanAffordability(input: {
  currency: Currency;
  months: readonly AffordabilityMonth[];
  existingLoans: readonly LoanDebtServiceResult[];
  newInstalment: Decimal;
  excludedOtherCurrencyLoans?: number;
}): AffordabilityResult {
  if (input.months.length !== AFFORDABILITY_MONTH_COUNT) {
    throw new RangeError(
      `Expected ${AFFORDABILITY_MONTH_COUNT} complete months, received ${input.months.length}.`,
    );
  }

  const months = [...input.months];
  const missing: string[] = [];

  const missingIncomeMonths = months
    .filter((month) => month.incomeRowCount === 0)
    .map((month) => monthLabel(month.key));
  if (missingIncomeMonths.length > 0) {
    missing.push(`Revenus non enregistrés pour : ${missingIncomeMonths.join(", ")}.`);
  }

  const missingExpenseMonths = months
    .filter((month) => month.expenseRowCount === 0)
    .map((month) => monthLabel(month.key));
  if (missingExpenseMonths.length > 0) {
    missing.push(`Dépenses non enregistrées pour : ${missingExpenseMonths.join(", ")}.`);
  }

  const rawIncome =
    missingIncomeMonths.length === 0
      ? average(months.map((month) => month.income))
      : null;
  if (rawIncome !== null && !rawIncome.greaterThan(0)) {
    missing.push(
      "Revenus mensuels moyens non positifs sur la période : l'évaluation est impossible.",
    );
  }
  const income = rawIncome !== null && rawIncome.greaterThan(0) ? rawIncome : null;

  const expenses =
    missingExpenseMonths.length === 0
      ? average(months.map((month) => month.expenses))
      : null;

  const unknownLoans = input.existingLoans.filter((loan) => loan.status === "UNKNOWN");
  for (const loan of unknownLoans) {
    missing.push(`Prêt « ${loan.label} » : ${loan.missing.join(", ")}.`);
  }

  let existingDebtService: Decimal | null = null;
  if (unknownLoans.length === 0) {
    let total = new Decimal(0);
    for (const loan of input.existingLoans) {
      if (loan.status === "KNOWN") {
        total = total.plus(loan.monthlyCost);
      }
    }
    existingDebtService = total;
  }
  const existingDebtSource: AffordabilitySource =
    existingDebtService === null
      ? "UNKNOWN"
      : input.existingLoans.some(
            (loan) => loan.status === "KNOWN" && loan.source === "DERIVED",
          )
        ? "DERIVED"
        : "RECORDED";

  const floorApplicable = input.currency === REMAINING_TO_LIVE_CURRENCY;
  if (!floorApplicable) {
    missing.push(
      `Seuil de reste à vivre indisponible pour ${input.currency} : seul ${REMAINING_TO_LIVE_CURRENCY} dispose d'un seuil documenté, aucune conversion n'est faite.`,
    );
  }

  const totalDebt =
    existingDebtService === null ? null : existingDebtService.plus(input.newInstalment);
  const debtRatioPercent =
    income !== null && totalDebt !== null
      ? totalDebt.dividedBy(income).times(100)
      : null;
  const remainingToLive =
    income !== null && expenses !== null && totalDebt !== null
      ? income.minus(expenses).minus(totalDebt)
      : null;

  let verdict: AffordabilityVerdict;
  if (
    missing.length === 0 &&
    debtRatioPercent !== null &&
    remainingToLive !== null
  ) {
    if (debtRatioPercent.greaterThan(MAX_DEBT_RATIO_PERCENT) || remainingToLive.isNegative()) {
      verdict = "RISKY";
    } else if (remainingToLive.lessThan(MIN_REMAINING_TO_LIVE)) {
      verdict = "TIGHT";
    } else {
      verdict = "ACCEPTABLE";
    }
  } else {
    verdict = "INSUFFICIENT_DATA";
  }

  const assumptions = [
    `Moyennes calculées sur les ${AFFORDABILITY_MONTH_COUNT} mois complets ${months[0].key} → ${months[months.length - 1].key}.`,
    "Virements internes appariés, opérations rattachées à un prêt et flux immobiliers déjà portés par leur transaction sont exclus des revenus et dépenses.",
    `Seuils documentés : taux d'endettement maximal ${MAX_DEBT_RATIO_PERCENT.toFixed(0)} % (inclus) ; reste à vivre minimal ${MIN_REMAINING_TO_LIVE.toFixed(2)} ${REMAINING_TO_LIVE_CURRENCY} par mois (inclus, appliqué uniquement en ${REMAINING_TO_LIVE_CURRENCY}).`,
  ];
  const excludedOtherCurrencyLoans = input.excludedOtherCurrencyLoans ?? 0;
  if (excludedOtherCurrencyLoans > 0) {
    assumptions.push(
      `${excludedOtherCurrencyLoans} prêt${excludedOtherCurrencyLoans > 1 ? "s" : ""} actif${excludedOtherCurrencyLoans > 1 ? "s" : ""} dans une autre devise non pris en compte : aucune conversion n'est faite.`,
    );
  }

  return {
    verdict,
    currency: input.currency,
    debtRatioPercent,
    remainingToLive,
    inputs: {
      income: { value: income, source: income === null ? "UNKNOWN" : "RECORDED" },
      realExpenses: {
        value: expenses,
        source: expenses === null ? "UNKNOWN" : "RECORDED",
      },
      existingDebtService: { value: existingDebtService, source: existingDebtSource },
      newInstalment: { value: input.newInstalment, source: "DERIVED" },
    },
    months,
    window: { startKey: months[0].key, endKey: months[months.length - 1].key },
    thresholds: {
      maxDebtRatioPercent: MAX_DEBT_RATIO_PERCENT,
      minRemainingToLive: MIN_REMAINING_TO_LIVE,
      minRemainingToLiveCurrency: REMAINING_TO_LIVE_CURRENCY,
      remainingFloorApplicable: floorApplicable,
    },
    missing,
    assumptions,
  };
}
