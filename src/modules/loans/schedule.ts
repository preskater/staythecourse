import Decimal from "decimal.js";
import { computeMonthlyPayment } from "@/lib/amortisation";
import type { Currency } from "@/lib/money";
import { clampPaymentDay, monthlyInsuranceCost, resolvePaymentDay, type LoanSummary } from "./domain";

/**
 * Loan payments, projected month by month (Prévisions tab).
 *
 * This is **not** the amortisation schedule M21-02 will own: no capital/interest split
 * is stored, no scenario is simulated and no balance is derived. It answers one narrow
 * question — "what does this loan cost in month M?" — from the terms the owner recorded,
 * so the « Prévisions » tab can show a payment that nothing else would.
 *
 * Conventions, inherited from the module:
 * - a missing figure is **unknown**: a loan without a first due date has no schedule,
 *   and a payment whose rate, term or insurance is unrecorded reads "non renseigné"
 *   rather than being understated;
 * - `termMonths` is the whole series, deferral included: the amortised instalment is
 *   therefore computed over `termMonths − interestOnlyMonths`, on the full principal,
 *   because a deferral pays interest only;
 * - the payment day is the first due date's day unless the owner typed one, clamped to
 *   the month's last day (the 31st → 28/29 February), like every recurring series;
 * - currencies are never converted.
 */

export type LoanPayment = {
  loanId: string;
  label: string;
  currency: Currency;
  /** Calendar day of the instalment, at UTC midnight like every operation date. */
  date: Date;
  /** Months since the first due date, 0-based: the series' own ordinal. */
  index: number;
  /** True during the interest-only deferral. */
  interestOnly: boolean;
  /** Principal + interest for that instalment; `null` = not computable. */
  instalment: Decimal | null;
  /** Monthly insurance; `null` = not recorded (or not derivable). */
  insurance: Decimal | null;
  /**
   * Known part of the outflow, `instalment + insurance`; `null` when the instalment
   * itself is unknown — an insurance premium alone is not a payment.
   */
  amount: Decimal | null;
  /**
   * False when one component is unknown: the amount is then **partial**, and the row
   * says which part is missing instead of pretending the total is complete.
   */
  complete: boolean;
  archived: boolean;
};

/**
 * The loan's instalment for a given month, or `null` when the series does not cover it.
 *
 * `null` is also the honest answer for a loan with no first due date: without it there
 * is no anchor, and inventing the start date (or the 1st) would fabricate a payment.
 * A loan whose recorded balance is zero is settled: its series stops there.
 */
export function loanPaymentForMonth(
  loan: LoanSummary,
  year: number,
  month: number,
): LoanPayment | null {
  if (!loan.firstDueDate) {
    return null;
  }

  // A recorded balance of zero is a statement that nothing is left to pay: continuing
  // the series would invent instalments the owner already settled (a repaid loan is
  // often archived, and archived loans stay in the forecast on purpose).
  if (loan.outstandingBalance !== null && loan.outstandingBalance.isZero()) {
    return null;
  }

  const index =
    (year - loan.firstDueDate.getUTCFullYear()) * 12 +
    ((month - 1) - loan.firstDueDate.getUTCMonth());

  if (index < 0) {
    return null;
  }

  // The term is the series' whole length, deferral included: one payment per month.
  if (loan.termMonths !== null && index >= loan.termMonths) {
    return null;
  }

  const day = resolvePaymentDay(loan.firstDueDate, loan.paymentDay);

  if (day === null) {
    return null;
  }

  const interestOnly = index < loan.interestOnlyMonths;
  const instalment = instalmentFor(loan, interestOnly);
  const insurance = monthlyInsuranceCost(loan);

  return {
    loanId: loan.id,
    label: loan.label,
    currency: loan.currency,
    date: new Date(Date.UTC(year, month - 1, clampPaymentDay(year, month, day))),
    index,
    interestOnly,
    instalment,
    insurance,
    amount:
      instalment === null ? null : instalment.plus(insurance ?? new Decimal(0)),
    complete: instalment !== null && insurance !== null,
    archived: loan.archived,
  };
}

/**
 * Principal + interest of one instalment.
 *
 * During the deferral only the interest is paid (`principal · monthly rate`); after it,
 * the constant annuity computed over the remaining amortising months. A zero rate is an
 * interest-free loan, so its deferral instalment is an explicit 0 — the same statement
 * `computeMonthlyPayment` makes.
 */
function instalmentFor(loan: LoanSummary, interestOnly: boolean): Decimal | null {
  if (loan.annualRate === null) {
    return null;
  }

  const monthlyRate = loan.annualRate.dividedBy(100).dividedBy(12);

  if (interestOnly) {
    return loan.initialPrincipal
      .times(monthlyRate)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

  if (loan.termMonths === null) {
    return null;
  }

  return computeMonthlyPayment({
    principal: loan.initialPrincipal,
    termMonths: loan.termMonths - loan.interestOnlyMonths,
    annualRatePercent: loan.annualRate,
  });
}

/**
 * Every payment of the given loans that falls in `[from, to)`.
 *
 * The window follows the same exclusive-end convention as every monthly read: a payment
 * dated on `to` belongs to the next month. Amounts may be partial (see
 * `LoanPayment.complete`); a loan with no schedule contributes nothing.
 */
export function loanPaymentsInRange(
  loans: readonly LoanSummary[],
  from: Date,
  to: Date,
): LoanPayment[] {
  const payments: LoanPayment[] = [];
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));

  while (cursor.getTime() < to.getTime()) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;

    for (const loan of loans) {
      const payment = loanPaymentForMonth(loan, year, month);

      if (payment && payment.date.getTime() >= from.getTime() && payment.date.getTime() < to.getTime()) {
        payments.push(payment);
      }
    }

    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }

  return payments.sort(
    (left, right) =>
      left.date.getTime() - right.date.getTime() || left.label.localeCompare(right.label, "fr"),
  );
}

/**
 * Loans that can never produce a payment in the forecast, with the missing field named.
 *
 * The « Prévisions » tab renders this so a loan that stays invisible says why instead of
 * looking broken — the failure mode that made the registry look disconnected.
 */
export function loansWithoutSchedule(loans: readonly LoanSummary[]): {
  loan: LoanSummary;
  reason: string;
}[] {
  return loans
    .filter((loan) => !loan.firstDueDate)
    .map((loan) => ({
      loan,
      reason:
        "Aucune première échéance enregistrée : sans date de départ, aucune échéance ne peut être placée.",
    }));
}
