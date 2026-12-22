import Decimal from "decimal.js";
import type {
  LoanSummary as RegistryLoanSummary,
  LoanWriteInput as RegistryLoanWriteInput,
} from "@/modules/loans/domain";
import { loanScheduleFor } from "@/modules/loans/reimbursement";
import type { LoanSummary, ValidatedLoanInput } from "./loans";

/**
 * Property financing adapter over the unified Loan registry (M21-06).
 *
 * Server-side only: it reads the amortisation engine for a usable schedule. Keeping
 * it separate from `loans.ts` lets the client loan form import the form schema without
 * shipping the engine to the browser.
 */

/**
 * The property financing view of a registry loan (M21-06).
 *
 * Returns `null` when the loan is not attached to a property. The monthly payment and
 * insurance come from the amortisation engine when the loan has a usable schedule;
 * otherwise the bank-stated recorded amounts are used — a migrated legacy loan keeps
 * showing exactly what the property page displayed before, and a partial loan stays
 * `null` ("non renseigné"), never zero and never an invented schedule.
 */
export function toPropertyLoanView(loan: RegistryLoanSummary): LoanSummary | null {
  if (loan.propertyId === null) {
    return null;
  }

  const schedule = loanScheduleFor(loan);
  const paymentAmount = schedule.ok
    ? schedule.schedule.totals.monthlyPayment
    : loan.recordedPaymentAmount;

  let insuranceAmount: Decimal | null;
  if (schedule.ok) {
    insuranceAmount = schedule.schedule.periods[0]?.insurance ?? null;
  } else if (loan.insuranceMode === "NONE") {
    insuranceAmount = new Decimal(0);
  } else if (loan.insuranceMode === "FIXED_MONTHLY") {
    insuranceAmount = loan.insuranceMonthlyAmount ?? loan.recordedInsuranceAmount;
  } else if (loan.insuranceMode === "RATE_OF_PRINCIPAL") {
    insuranceAmount =
      loan.insuranceRate === null
        ? null
        : loan.initialPrincipal
            .times(loan.insuranceRate)
            .dividedBy(100)
            .dividedBy(12)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  } else {
    insuranceAmount = loan.recordedInsuranceAmount;
  }

  return {
    id: loan.id,
    propertyId: loan.propertyId,
    label: loan.label,
    currency: loan.currency,
    initialPrincipal: loan.initialPrincipal,
    outstandingBalance: loan.outstandingBalance,
    balanceAsOf: loan.balanceAsOf,
    interestRate: loan.annualRate,
    termMonths: loan.termMonths,
    paymentAmount,
    insuranceAmount,
    startDate: loan.startDate,
    endDate: loan.endDate,
    notes: loan.notes,
  };
}

function legacyInsuranceToRegistry(amount: Decimal | null): {
  insuranceMode: "NONE" | "FIXED_MONTHLY" | null;
  insuranceMonthlyAmount: Decimal | null;
} {
  if (amount === null) {
    return { insuranceMode: null, insuranceMonthlyAmount: null };
  }
  if (amount.isZero()) {
    return { insuranceMode: "NONE", insuranceMonthlyAmount: null };
  }
  return { insuranceMode: "FIXED_MONTHLY", insuranceMonthlyAmount: amount };
}

/** Maps the legacy property-loan form into a registry create write (M21-06). */
export function toRegistryLoanWrite(
  values: ValidatedLoanInput,
): RegistryLoanWriteInput {
  const insurance = legacyInsuranceToRegistry(values.insuranceAmount);

  return {
    label: values.label,
    lender: null,
    notes: values.notes,
    purpose: "REAL_ESTATE_INVESTMENT",
    currency: values.currency,
    initialPrincipal: values.initialPrincipal,
    annualRate: values.interestRate,
    termMonths: values.termMonths,
    startDate: values.startDate,
    firstDueDate: null,
    paymentDay: null,
    interestOnlyMonths: 0,
    insuranceMode: insurance.insuranceMode,
    insuranceMonthlyAmount: insurance.insuranceMonthlyAmount,
    insuranceRate: null,
    fees: null,
    propertyId: values.propertyId,
    outstandingBalance: values.outstandingBalance,
    balanceAsOf: values.balanceAsOf,
    endDate: values.endDate,
    recordedPaymentAmount: values.paymentAmount,
    recordedInsuranceAmount: values.insuranceAmount,
  };
}

/**
 * Maps an edit from the property-loan form onto the existing registry loan.
 *
 * Registry-only fields (`firstDueDate`, `paymentDay`, deferral, `fees`, `lender`,
 * purpose) are preserved. A rate-based insurance (RATE_OF_PRINCIPAL/RATE_OF_BALANCE)
 * keeps its mode and rate: the form's amount only updates the recorded insurance.
 */
export function toRegistryLoanUpdate(
  existing: RegistryLoanSummary,
  values: ValidatedLoanInput,
): RegistryLoanWriteInput {
  const rateBasedInsurance =
    existing.insuranceMode === "RATE_OF_PRINCIPAL" ||
    existing.insuranceMode === "RATE_OF_BALANCE";
  const insurance = rateBasedInsurance
    ? {
        insuranceMode: existing.insuranceMode,
        insuranceMonthlyAmount: existing.insuranceMonthlyAmount,
      }
    : legacyInsuranceToRegistry(values.insuranceAmount);

  return {
    label: values.label,
    lender: existing.lender,
    notes: values.notes,
    purpose: existing.purpose,
    currency: values.currency,
    initialPrincipal: values.initialPrincipal,
    annualRate: values.interestRate,
    termMonths: values.termMonths,
    startDate: values.startDate,
    firstDueDate: existing.firstDueDate,
    paymentDay: existing.paymentDay,
    interestOnlyMonths: existing.interestOnlyMonths,
    insuranceMode: insurance.insuranceMode,
    insuranceMonthlyAmount: insurance.insuranceMonthlyAmount,
    insuranceRate: rateBasedInsurance ? existing.insuranceRate : null,
    fees: existing.fees,
    propertyId: values.propertyId,
    outstandingBalance: values.outstandingBalance,
    balanceAsOf: values.balanceAsOf,
    endDate: values.endDate,
    recordedPaymentAmount: values.paymentAmount,
    recordedInsuranceAmount: values.insuranceAmount,
  };
}
