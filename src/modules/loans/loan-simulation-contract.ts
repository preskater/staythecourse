import Decimal from "decimal.js";
import { toDateOnlyString } from "@/lib/dates";
import type { Currency } from "@/lib/money";
import type {
  AffordabilityInputValue,
  AffordabilityResult,
  AffordabilitySource,
  AffordabilityVerdict,
} from "./affordability";
import {
  groupPeriodsByYear,
  type AmortisationSchedule,
  type LoanTerms,
} from "./amortisation";
import type { LoanFormValues } from "./domain";

/**
 * Wire shape of a loan simulation (M21-04).
 *
 * `Decimal` and `Date` objects cannot cross the Server Action boundary: every amount
 * becomes its two-decimal string, every calendar day `YYYY-MM-DD`, the effective
 * annual rate its four-decimal string or `null` when unavailable. Grouping the
 * periods by calendar year keeps the summary and the schedule on the same numbers
 * the engine produced (M21-02).
 */

export type SerializedLoanSimulationPeriod = {
  index: number;
  dueDate: string;
  openingBalance: string;
  interest: string;
  principal: string;
  insurance: string;
  totalPayment: string;
  closingBalance: string;
  interestOnly: boolean;
};

export type SerializedLoanSimulationYear = {
  year: number;
  periods: SerializedLoanSimulationPeriod[];
  subtotals: {
    interest: string;
    principal: string;
    insurance: string;
    totalPayment: string;
  };
};

export type SerializedAffordabilityInput = {
  value: string | null;
  source: AffordabilitySource;
};

export type SerializedAffordabilityAssessment = {
  verdict: AffordabilityVerdict;
  currency: Currency;
  /** Percentage rounded half-up to two decimals for display; the verdict used the exact ratio. */
  debtRatioPercent: string | null;
  remainingToLive: string | null;
  inputs: {
    income: SerializedAffordabilityInput;
    realExpenses: SerializedAffordabilityInput;
    existingDebtService: SerializedAffordabilityInput;
    newInstalment: SerializedAffordabilityInput;
  };
  /** Per-month values; `null` means the month had no qualifying row on that side. */
  months: { key: string; income: string | null; expenses: string | null }[];
  window: { startKey: string; endKey: string };
  thresholds: {
    maxDebtRatioPercent: string;
    minRemainingToLive: string;
    minRemainingToLiveCurrency: Currency;
    remainingFloorApplicable: boolean;
  };
  missing: string[];
  assumptions: string[];
};

export type SerializedLoanSimulationResult = {
  currency: Currency;
  /** Constant amortising instalment (principal + interest) after any deferral. */
  monthlyPayment: string;
  /** Insurance of the first period; `0.00` when there is none. */
  monthlyInsurance: string;
  /** `monthlyPayment + monthlyInsurance` (the annuity, first-month insurance). */
  monthlyPaymentWithInsurance: string;
  /** True when the insurance changes from period to period (rate of balance). */
  insuranceVaries: boolean;
  totalInterest: string;
  totalInsurance: string;
  totalFees: string;
  totalCost: string;
  effectiveAnnualRate: string | null;
  termMonths: number;
  endDate: string;
  deferredMonths: number;
  years: SerializedLoanSimulationYear[];
  affordability: SerializedAffordabilityAssessment;
  /** Plain values for the pre-filled loan creation form (#161); never persisted here. */
  loanForm: LoanFormValues;
};

export type LoanSimulationResult = {
  terms: LoanTerms;
  schedule: AmortisationSchedule;
  prefill: LoanFormValues;
  affordability: AffordabilityResult;
};

function serializeAffordabilityInput(
  input: AffordabilityInputValue,
): SerializedAffordabilityInput {
  return {
    value: input.value === null ? null : input.value.toFixed(2),
    source: input.source,
  };
}

export function serializeAffordabilityAssessment(
  result: AffordabilityResult,
): SerializedAffordabilityAssessment {
  return {
    verdict: result.verdict,
    currency: result.currency,
    debtRatioPercent:
      result.debtRatioPercent === null
        ? null
        : result.debtRatioPercent
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed(2),
    remainingToLive:
      result.remainingToLive === null ? null : result.remainingToLive.toFixed(2),
    inputs: {
      income: serializeAffordabilityInput(result.inputs.income),
      realExpenses: serializeAffordabilityInput(result.inputs.realExpenses),
      existingDebtService: serializeAffordabilityInput(result.inputs.existingDebtService),
      newInstalment: serializeAffordabilityInput(result.inputs.newInstalment),
    },
    months: result.months.map((month) => ({
      key: month.key,
      income: month.incomeRowCount === 0 ? null : month.income.toFixed(2),
      expenses: month.expenseRowCount === 0 ? null : month.expenses.toFixed(2),
    })),
    window: result.window,
    thresholds: {
      maxDebtRatioPercent: result.thresholds.maxDebtRatioPercent.toFixed(2),
      minRemainingToLive: result.thresholds.minRemainingToLive.toFixed(2),
      minRemainingToLiveCurrency: result.thresholds.minRemainingToLiveCurrency,
      remainingFloorApplicable: result.thresholds.remainingFloorApplicable,
    },
    missing: result.missing,
    assumptions: result.assumptions,
  };
}

export function serializeLoanSimulationResult(
  result: LoanSimulationResult,
): SerializedLoanSimulationResult {
  const { terms, schedule, prefill, affordability } = result;
  const firstInsurance = schedule.periods[0]?.insurance ?? new Decimal(0);
  const lastPeriod = schedule.periods[schedule.periods.length - 1];

  return {
    currency: terms.currency,
    monthlyPayment: schedule.totals.monthlyPayment.toFixed(2),
    monthlyInsurance: firstInsurance.toFixed(2),
    monthlyPaymentWithInsurance: schedule.totals.monthlyPayment
      .plus(firstInsurance)
      .toFixed(2),
    insuranceVaries: schedule.periods.some(
      (period) => !period.insurance.equals(firstInsurance),
    ),
    totalInterest: schedule.totals.totalInterest.toFixed(2),
    totalInsurance: schedule.totals.totalInsurance.toFixed(2),
    totalFees: schedule.totals.totalFees.toFixed(2),
    totalCost: schedule.totals.totalCost.toFixed(2),
    effectiveAnnualRate:
      schedule.totals.effectiveAnnualRate === null
        ? null
        : schedule.totals.effectiveAnnualRate.toFixed(4),
    termMonths: schedule.totals.numberOfPeriods,
    endDate: toDateOnlyString(lastPeriod.dueDate),
    deferredMonths: terms.interestOnlyMonths,
    years: groupPeriodsByYear(schedule.periods).map((group) => ({
      year: group.year,
      periods: group.periods.map((period) => ({
        index: period.index,
        dueDate: toDateOnlyString(period.dueDate),
        openingBalance: period.openingBalance.toFixed(2),
        interest: period.interest.toFixed(2),
        principal: period.principal.toFixed(2),
        insurance: period.insurance.toFixed(2),
        totalPayment: period.totalPayment.toFixed(2),
        closingBalance: period.closingBalance.toFixed(2),
        interestOnly: period.interestOnly,
      })),
      subtotals: {
        interest: group.subtotals.interest.toFixed(2),
        principal: group.subtotals.principal.toFixed(2),
        insurance: group.subtotals.insurance.toFixed(2),
        totalPayment: group.subtotals.totalPayment.toFixed(2),
      },
    })),
    affordability: serializeAffordabilityAssessment(affordability),
    loanForm: prefill,
  };
}
