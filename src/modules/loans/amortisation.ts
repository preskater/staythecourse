import Decimal from "decimal.js";
import { z } from "zod";
import { computeMonthlyPayment } from "@/lib/amortisation";
import {
  SUPPORTED_CURRENCIES,
  isSupportedCurrency,
  type Currency,
} from "@/lib/money";
import {
  LOAN_INSURANCE_MODES,
  MAX_TERM_MONTHS,
  clampPaymentDay,
  type LoanInsuranceMode,
} from "./domain";

/**
 * The loan amortisation engine (M21-02).
 *
 * Pure computation: no I/O, no clock, no randomness. The same terms always produce
 * the same schedule. This engine is the single source of truth for M21-04
 * (simulation), M21-05 (affordability) and M21-07 (CSV export).
 *
 * Rules, documented because an undocumented figure is not verifiable:
 *
 * - **Complete terms only.** A missing rate, term, first due date or insurance
 *   parameter is rejected with `InvalidLoanTermsError`, never treated as zero.
 *   `fees` is the explicit amount (0 when there are none); "not recorded" stays a
 *   caller concern.
 * - **Monthly rate.** `i = annualRate / 100 / 12`, kept unrounded for the schedule.
 * - **Instalment.** Standard annuity `M = P × i / (1 − (1 + i)^(−n))` rounded
 *   half-up to the cent, where `n` is the amortising length — the term after any
 *   interest-only deferral. A zero-rate loan uses `M = P / n`, also rounded
 *   half-up; the last instalment absorbs the residue.
 * - **Per-period interest.** `interest = round(openingBalance × i, 2, half-up)`.
 *   Principal is `M − interest`, except on the last period, which repays the
 *   remaining balance in full so the schedule sums exactly: sum of principal
 *   equals the initial principal and the closing balance is `0.00`. The last
 *   instalment therefore absorbs every rounding residue. When cent rounding makes
 *   the constant instalment clear the balance before the last period (tiny or
 *   very high-rate loans), that period repays the remainder and the later periods
 *   carry zero interest and principal; insurance keeps its mode's rule.
 * - **Term.** `termMonths` is the whole series, deferral included: the schedule
 *   always has `termMonths` periods. The first `interestOnlyMonths` pay interest
 *   (and insurance) only, leaving the balance untouched; the annuity then runs
 *   over the remaining `termMonths − interestOnlyMonths` periods on the full
 *   principal. `interestOnlyMonths ≥ termMonths` is rejected.
 * - **Insurance.** Never part of the principal. Per period, rounded half-up to
 *   the cent: `NONE` → 0; `FIXED_MONTHLY` → the fixed amount;
 *   `RATE_OF_PRINCIPAL` → `principal × rate / 100 / 12`; `RATE_OF_BALANCE` →
 *   `openingBalance × rate / 100 / 12`. It is charged during the deferral too and
 *   is included in every period's `totalPayment` and in the total cost.
 * - **Fees.** Charged once, at t = 0. They enter the total cost and the effective
 *   rate, never a period row.
 * - **Total cost.** `totalInterest + totalInsurance + totalFees`; the borrowed
 *   principal is not a cost.
 * - **Due dates.** Month `k` is the month of `firstDueDate` shifted by `k` months
 *   (UTC), with the day `paymentDay` clamped to the last day of short months
 *   (31 → 28/29 February, 30 April). If `paymentDay` differs from the first due
 *   date's day, period 0 is still that month, on the clamped payment day — the
 *   same convention as `schedule.ts`. Callers resolve a nullable `paymentDay`
 *   with `resolvePaymentDay` before calling the engine.
 * - **Effective annual rate (TAEG).** Cashflows: `+(principal − fees)` at t = 0,
 *   then `−(interest + principal + insurance)` for each period k = 1..n. The
 *   monthly rate `r` is the bisection root of `NPV(r) = 0` on the bracket
 *   `[0, hi]`, `hi` doubled from 1 until the NPV changes sign; tolerance
 *   `1e-12` on the monthly interval. The reported figure is the annual effective
 *   percentage `((1 + r)^12 − 1) × 100`, rounded half-up to 4 decimals. It is
 *   `null` when the cashflows have no sign change — net proceeds `principal − fees`
 *   are not positive (`fees ≥ principal`), so no positive rate exists.
 * - **One currency.** Terms carry a single currency and no conversion happens.
 * - **Period index** is 0-based, like `schedule.ts`: months since the first due
 *   date. `interestOnly` marks deferral rows.
 */

export type LoanTerms = {
  /** Positive magnitude, at most two decimals. */
  initialPrincipal: Decimal;
  /** Annual percentage, 0–100, at most four decimals. */
  annualRate: Decimal;
  /** Whole series length, deferral included, 1..MAX_TERM_MONTHS. */
  termMonths: number;
  /** Anchors the month of period 0; its day is ignored when `paymentDay` is given. */
  firstDueDate: Date;
  /** 1–31, clamped per month. */
  paymentDay: number;
  /** Interest-only periods at the start of the series, 0..termMonths − 1. */
  interestOnlyMonths: number;
  insuranceMode: LoanInsuranceMode;
  /** Required for `FIXED_MONTHLY`, ignored otherwise. */
  insuranceMonthlyAmount: Decimal | null;
  /** Required for `RATE_OF_PRINCIPAL` and `RATE_OF_BALANCE`, 0–100 annual percentage. */
  insuranceRate: Decimal | null;
  /** Processing fees paid at closing, non-negative, at most two decimals. */
  fees: Decimal;
  currency: Currency;
};

export type AmortisationPeriod = {
  /** 0-based month since the first due date. */
  index: number;
  /** Calendar day at UTC midnight. */
  dueDate: Date;
  openingBalance: Decimal;
  interest: Decimal;
  principal: Decimal;
  insurance: Decimal;
  /** `interest + principal + insurance`: the cash outflow of the period. */
  totalPayment: Decimal;
  closingBalance: Decimal;
  /** True during the interest-only deferral. */
  interestOnly: boolean;
};

export type AmortisationTotals = {
  /** Constant amortising instalment (principal + interest) after any deferral. */
  monthlyPayment: Decimal;
  totalInterest: Decimal;
  totalInsurance: Decimal;
  totalFees: Decimal;
  /** `totalInterest + totalInsurance + totalFees`; principal excluded. */
  totalCost: Decimal;
  /** Annual effective rate as a percentage, 4 decimals; `null` when unavailable. */
  effectiveAnnualRate: Decimal | null;
  numberOfPeriods: number;
};

export type AmortisationSchedule = {
  periods: AmortisationPeriod[];
  totals: AmortisationTotals;
};

export type AmortisationYearGroup = {
  year: number;
  periods: AmortisationPeriod[];
  subtotals: {
    interest: Decimal;
    principal: Decimal;
    insurance: Decimal;
    totalPayment: Decimal;
  };
};

export type LoanTermsIssue = {
  field: keyof LoanTerms;
  message: string;
};

export class InvalidLoanTermsError extends Error {
  readonly issues: LoanTermsIssue[];

  constructor(issues: LoanTermsIssue[]) {
    super(issues.map((issue) => issue.message).join(" "));
    this.name = "InvalidLoanTermsError";
    this.issues = issues;
  }
}

const EFFECTIVE_RATE_TOLERANCE = new Decimal("1e-12");
/** Guard against a pathological loop: doubling 200 times covers any valid schedule. */
const EFFECTIVE_RATE_MAX_DOUBLINGS = 200;

function isFiniteDecimal(value: unknown): value is Decimal {
  return Decimal.isDecimal(value) && value.isFinite();
}

function moneyIssue(value: unknown, positive: boolean): string | null {
  if (!isFiniteDecimal(value)) {
    return "Valeur monétaire invalide.";
  }
  if (positive ? !value.greaterThan(0) : value.isNegative()) {
    return positive ? "La valeur doit être supérieure à zéro." : "La valeur ne peut pas être négative.";
  }
  if (value.decimalPlaces() > 2) {
    return "Le montant doit être arrondi au centime.";
  }
  return null;
}

function rateIssue(value: unknown): string | null {
  if (!isFiniteDecimal(value) || value.isNegative() || value.greaterThan(100)) {
    return "Le taux doit être compris entre 0 et 100 %.";
  }
  if (value.decimalPlaces() > 4) {
    return "Le taux accepte au plus quatre décimales.";
  }
  return null;
}

/**
 * Every business rule on the terms, shared by the engine and the zod boundary
 * schema so both reject the same inputs with the same messages.
 */
export function loanTermsIssues(terms: LoanTerms): LoanTermsIssue[] {
  const issues: LoanTermsIssue[] = [];
  const add = (field: keyof LoanTerms, message: string): void => {
    issues.push({ field, message });
  };

  const principalIssue = moneyIssue(terms.initialPrincipal, true);
  if (principalIssue) {
    add("initialPrincipal", principalIssue);
  }

  const annualRateIssue = rateIssue(terms.annualRate);
  if (annualRateIssue) {
    add("annualRate", annualRateIssue);
  }

  const termValid =
    Number.isInteger(terms.termMonths) &&
    terms.termMonths >= 1 &&
    terms.termMonths <= MAX_TERM_MONTHS;
  if (!termValid) {
    add(
      "termMonths",
      `La durée doit être un nombre entier de mois compris entre 1 et ${MAX_TERM_MONTHS}.`,
    );
  }

  if (!(terms.firstDueDate instanceof Date) || Number.isNaN(terms.firstDueDate.getTime())) {
    add("firstDueDate", "La première échéance est une date invalide.");
  }

  if (
    !Number.isInteger(terms.paymentDay) ||
    terms.paymentDay < 1 ||
    terms.paymentDay > 31
  ) {
    add("paymentDay", "Le jour de paiement doit être compris entre 1 et 31.");
  }

  if (!Number.isInteger(terms.interestOnlyMonths) || terms.interestOnlyMonths < 0) {
    add(
      "interestOnlyMonths",
      "La période de différé doit être un nombre entier de mois positif ou nul.",
    );
  } else if (termValid && terms.interestOnlyMonths >= terms.termMonths) {
    add("interestOnlyMonths", "La période de différé doit être inférieure à la durée totale.");
  }

  if (!LOAN_INSURANCE_MODES.includes(terms.insuranceMode)) {
    add("insuranceMode", "Mode d'assurance inconnu.");
  } else if (terms.insuranceMode === "FIXED_MONTHLY") {
    const amountIssue = moneyIssue(terms.insuranceMonthlyAmount, true);
    if (amountIssue) {
      add("insuranceMonthlyAmount", amountIssue);
    }
  } else if (
    terms.insuranceMode === "RATE_OF_PRINCIPAL" ||
    terms.insuranceMode === "RATE_OF_BALANCE"
  ) {
    const insuranceRateIssue = rateIssue(terms.insuranceRate);
    if (insuranceRateIssue) {
      add("insuranceRate", insuranceRateIssue);
    }
  }

  const feesIssue = moneyIssue(terms.fees, false);
  if (feesIssue) {
    add("fees", feesIssue);
  }

  if (!isSupportedCurrency(terms.currency)) {
    add("currency", "Devise non prise en charge.");
  }

  return issues;
}

/**
 * Boundary schema for the same `LoanTerms` the engine takes. The business rules
 * come from `loanTermsIssues`, so the schema and the engine can never disagree.
 */
export const loanTermsSchema = z
  .object({
    initialPrincipal: z.instanceof(Decimal),
    annualRate: z.instanceof(Decimal),
    termMonths: z.number().int(),
    firstDueDate: z.date(),
    paymentDay: z.number().int(),
    interestOnlyMonths: z.number().int(),
    insuranceMode: z.enum(LOAN_INSURANCE_MODES),
    insuranceMonthlyAmount: z.instanceof(Decimal).nullable(),
    insuranceRate: z.instanceof(Decimal).nullable(),
    fees: z.instanceof(Decimal),
    currency: z.enum(SUPPORTED_CURRENCIES),
  })
  .superRefine((terms, ctx) => {
    for (const issue of loanTermsIssues(terms)) {
      ctx.addIssue({ code: "custom", message: issue.message, path: [issue.field] });
    }
  });

function cents(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function periodInsurance(
  terms: LoanTerms,
  fixedMonthly: Decimal,
  insuranceRate: Decimal,
  openingBalance: Decimal,
): Decimal {
  switch (terms.insuranceMode) {
    case "NONE":
      return new Decimal(0);
    case "FIXED_MONTHLY":
      return cents(fixedMonthly);
    case "RATE_OF_PRINCIPAL":
      return cents(terms.initialPrincipal.times(insuranceRate).dividedBy(100).dividedBy(12));
    case "RATE_OF_BALANCE":
      return cents(openingBalance.times(insuranceRate).dividedBy(100).dividedBy(12));
  }
}

function dueDateFor(firstDueDate: Date, paymentDay: number, index: number): Date {
  const monthOffset = firstDueDate.getUTCMonth() + index;
  const year = firstDueDate.getUTCFullYear() + Math.floor(monthOffset / 12);
  const month = (monthOffset % 12) + 1;
  return new Date(Date.UTC(year, month - 1, clampPaymentDay(year, month, paymentDay)));
}

function effectiveAnnualRate(
  periods: readonly AmortisationPeriod[],
  netProceeds: Decimal,
): Decimal | null {
  // Repayments are positive outflows, so the cashflows can only change sign when
  // the owner actually receives money: fees at or above the principal leave the
  // NPV strictly positive at every rate.
  if (!netProceeds.greaterThan(0)) {
    return null;
  }

  const npv = (monthlyRate: Decimal): Decimal => {
    const discount = new Decimal(1).plus(monthlyRate);
    let presentValue = new Decimal(0);
    // Horner over the periods: one division per period instead of a power.
    for (let index = periods.length - 1; index >= 0; index -= 1) {
      presentValue = periods[index].totalPayment.plus(presentValue).dividedBy(discount);
    }
    return presentValue.minus(netProceeds);
  };

  const atZero = npv(new Decimal(0));
  if (atZero.isZero()) {
    return new Decimal(0);
  }
  if (atZero.isNegative()) {
    return null;
  }

  let low = new Decimal(0);
  let high = new Decimal(1);
  let highValue = npv(high);
  let doublings = 0;
  while (highValue.greaterThan(0) && doublings < EFFECTIVE_RATE_MAX_DOUBLINGS) {
    low = high;
    high = high.times(2);
    highValue = npv(high);
    doublings += 1;
  }
  if (highValue.greaterThan(0)) {
    return null;
  }

  while (high.minus(low).greaterThan(EFFECTIVE_RATE_TOLERANCE)) {
    const middle = low.plus(high).dividedBy(2);
    if (npv(middle).greaterThan(0)) {
      low = middle;
    } else {
      high = middle;
    }
  }

  const monthlyRate = low.plus(high).dividedBy(2);
  return new Decimal(1)
    .plus(monthlyRate)
    .pow(12)
    .minus(1)
    .times(100)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

/**
 * Builds the full amortisation schedule and totals for validated terms.
 *
 * Throws `InvalidLoanTermsError` when the terms break a rule; never returns NaN,
 * Infinity or a negative balance.
 */
export function amortiseLoan(terms: LoanTerms): AmortisationSchedule {
  const issues = loanTermsIssues(terms);
  if (issues.length > 0) {
    throw new InvalidLoanTermsError(issues);
  }

  const amortisingMonths = terms.termMonths - terms.interestOnlyMonths;
  const annualRate = terms.annualRate;
  const monthlyRate = annualRate.dividedBy(100).dividedBy(12);
  const fixedInsurance = terms.insuranceMonthlyAmount ?? new Decimal(0);
  const insuranceRate = terms.insuranceRate ?? new Decimal(0);

  const annuity = computeMonthlyPayment({
    principal: terms.initialPrincipal,
    termMonths: amortisingMonths,
    annualRatePercent: annualRate,
  });
  // Unreachable: the terms were validated above and the amortising length is ≥ 1.
  if (annuity === null) {
    throw new InvalidLoanTermsError([
      { field: "termMonths", message: "La durée d'amortissement est invalide." },
    ]);
  }

  const periods: AmortisationPeriod[] = [];
  let balance = terms.initialPrincipal;
  let totalInterest = new Decimal(0);
  let totalInsurance = new Decimal(0);

  for (let index = 0; index < terms.termMonths; index += 1) {
    const interestOnly = index < terms.interestOnlyMonths;
    const openingBalance = balance;
    const interest = cents(openingBalance.times(monthlyRate));
    const insurance = periodInsurance(terms, fixedInsurance, insuranceRate, openingBalance);

    let principal: Decimal;
    let payment: Decimal;
    if (interestOnly) {
      principal = new Decimal(0);
      payment = interest;
    } else {
      const scheduled =
        index === terms.termMonths - 1 ? openingBalance : annuity.minus(interest);
      if (scheduled.greaterThanOrEqualTo(openingBalance)) {
        // The last instalment — or rounding that cleared the balance early — repays
        // whatever remains, absorbing the residue; later periods carry no principal.
        principal = openingBalance;
        payment = openingBalance.plus(interest);
        balance = new Decimal(0);
      } else {
        principal = scheduled;
        payment = annuity;
        balance = openingBalance.minus(principal);
      }
    }

    totalInterest = totalInterest.plus(interest);
    totalInsurance = totalInsurance.plus(insurance);

    periods.push({
      index,
      dueDate: dueDateFor(terms.firstDueDate, terms.paymentDay, index),
      openingBalance,
      interest,
      principal,
      insurance,
      totalPayment: payment.plus(insurance),
      closingBalance: balance,
      interestOnly,
    });
  }

  const totalFees = terms.fees;
  const totalCost = totalInterest.plus(totalInsurance).plus(totalFees);

  return {
    periods,
    totals: {
      monthlyPayment: annuity,
      totalInterest,
      totalInsurance,
      totalFees,
      totalCost,
      effectiveAnnualRate: effectiveAnnualRate(
        periods,
        terms.initialPrincipal.minus(totalFees),
      ),
      numberOfPeriods: periods.length,
    },
  };
}

/**
 * Groups schedule periods by calendar year (UTC) with subtotals, in ascending
 * year order. Used by the summary view and the CSV export.
 */
export function groupPeriodsByYear(
  periods: readonly AmortisationPeriod[],
): AmortisationYearGroup[] {
  const buckets = new Map<number, AmortisationPeriod[]>();

  for (const period of periods) {
    const year = period.dueDate.getUTCFullYear();
    const bucket = buckets.get(year) ?? [];
    bucket.push(period);
    buckets.set(year, bucket);
  }

  return [...buckets.entries()]
    .sort(([left], [right]) => left - right)
    .map(([year, yearPeriods]) => ({
      year,
      periods: yearPeriods,
      subtotals: yearPeriods.reduce(
        (subtotals, period) => ({
          interest: subtotals.interest.plus(period.interest),
          principal: subtotals.principal.plus(period.principal),
          insurance: subtotals.insurance.plus(period.insurance),
          totalPayment: subtotals.totalPayment.plus(period.totalPayment),
        }),
        {
          interest: new Decimal(0),
          principal: new Decimal(0),
          insurance: new Decimal(0),
          totalPayment: new Decimal(0),
        },
      ),
    }));
}
