import Decimal from "decimal.js";
import { z } from "zod";
import { isValidMonthKey, parseMonthKey, toDateOnlyString } from "@/lib/dates";
import {
  amount,
  currencyCode,
  optionalAmount,
  optionalId,
  optionalInt,
  optionalRate,
  optionalText,
} from "@/lib/validation";
import type { LoanTerms } from "./amortisation";
import {
  LOAN_INSURANCE_MODES,
  LOAN_PURPOSES,
  MAX_TERM_MONTHS,
  clampPaymentDay,
  normaliseInsuranceFields,
  type LoanFormValues,
  type LoanPurpose,
} from "./domain";

/**
 * Loan simulation input contract (M21-04).
 *
 * The form sends strings, exactly like the registry's loan form: the same validation
 * helpers parse French decimals ("200 000,00", "3,45 %") and calendar values, on the
 * client as hints and again on the server, which never trusts the browser.
 *
 * A simulation needs complete terms: an empty rate or term is a field error, never
 * zero — the engine cannot compute an honest schedule from a missing figure. Fees
 * are explicit too (the form starts at 0 so a zero is typed, not assumed).
 *
 * The schema's output is converted to `LoanTerms` for the amortisation engine
 * (M21-02), which validates the values a second time.
 */

export const TERM_UNITS = ["MONTHS", "YEARS"] as const;
export type TermUnit = (typeof TERM_UNITS)[number];

const REQUIRED_RATE_MESSAGE = "Renseignez le taux annuel pour simuler le prêt.";
const RATE_RANGE_MESSAGE = "Le taux doit être compris entre 0 et 100 %.";
const REQUIRED_TERM_MESSAGE = "Renseignez la durée du prêt.";
const TERM_POSITIVE_MESSAGE = "La durée doit être supérieure ou égale à 1.";
const FIRST_DUE_MONTH_MESSAGE = "Mois attendu au format AAAA-MM.";
const PAYMENT_DAY_MESSAGE = "Le jour de paiement doit être compris entre 1 et 31.";
const INSURANCE_AMOUNT_MESSAGE =
  "Renseignez le montant mensuel d'assurance, ou choisissez « Aucune assurance ».";
const INSURANCE_RATE_MESSAGE =
  "Renseignez le taux d'assurance, ou choisissez « Aucune assurance ».";
const DEFERRAL_MESSAGE = "La période de différé doit être inférieure à la durée totale.";

const requiredRate = optionalRate.transform((value, ctx) => {
  if (value === null) {
    ctx.addIssue({ code: "custom", message: REQUIRED_RATE_MESSAGE });
    return z.NEVER;
  }
  if (value.isNegative() || value.greaterThan(100)) {
    ctx.addIssue({ code: "custom", message: RATE_RANGE_MESSAGE });
    return z.NEVER;
  }
  return value;
});

const requiredTermValue = optionalInt.transform((value, ctx) => {
  if (value === null) {
    ctx.addIssue({ code: "custom", message: REQUIRED_TERM_MESSAGE });
    return z.NEVER;
  }
  if (value < 1) {
    ctx.addIssue({ code: "custom", message: TERM_POSITIVE_MESSAGE });
    return z.NEVER;
  }
  return value;
});

const requiredFees = optionalAmount.transform((value, ctx) => {
  if (value === null) {
    ctx.addIssue({
      code: "custom",
      message: "Indiquez les frais de dossier (0 s'il n'y en a pas).",
    });
    return z.NEVER;
  }
  if (value.isNegative()) {
    ctx.addIssue({
      code: "custom",
      message: "Les frais de dossier ne peuvent pas être négatifs.",
    });
    return z.NEVER;
  }
  return value;
});

const paymentDayField = optionalInt.transform((value, ctx) => {
  if (value === null) {
    return 1;
  }
  if (value < 1 || value > 31) {
    ctx.addIssue({ code: "custom", message: PAYMENT_DAY_MESSAGE });
    return z.NEVER;
  }
  return value;
});

const interestOnlyField = optionalInt.transform((value) => value ?? 0);

const simulationFields = z.object({
  initialPrincipal: amount.refine(
    (value) => value.greaterThan(0),
    "Le montant doit être supérieur à zéro.",
  ),
  currency: currencyCode,
  annualRate: requiredRate,
  termValue: requiredTermValue,
  termUnit: z.enum(TERM_UNITS, "Unité de durée inconnue.").default("MONTHS"),
  firstDueMonth: z
    .string()
    .trim()
    .refine(
      // `parseMonthKey` accepts years 1970–9999; refuse earlier years as a field error
      // instead of letting the date helper throw outside the form.
      (value) => isValidMonthKey(value) && Number(value.slice(0, 4)) >= 1970,
      FIRST_DUE_MONTH_MESSAGE,
    ),
  paymentDay: paymentDayField,
  interestOnlyMonths: interestOnlyField,
  insuranceMode: z.enum(LOAN_INSURANCE_MODES, "Mode d'assurance inconnu.").default("NONE"),
  insuranceMonthlyAmount: optionalAmount.refine(
    (value) => value === null || value.greaterThan(0),
    "La valeur doit être supérieure à zéro.",
  ),
  insuranceRate: optionalRate.refine(
    (value) =>
      value === null || (!value.isNegative() && value.lessThanOrEqualTo(100)),
    "Le taux d'assurance doit être compris entre 0 et 100 %.",
  ),
  fees: requiredFees,
  lender: optionalText(160, "Le prêteur est limité à 160 caractères."),
  purpose: z.enum(LOAN_PURPOSES, "Objet du prêt inconnu.").default("OTHER"),
  propertyId: optionalId,
});

export const loanSimulationInputSchema = simulationFields.superRefine((value, ctx) => {
  const termMonths = termMonthsOf(value.termValue, value.termUnit);
  if (termMonths > MAX_TERM_MONTHS) {
    ctx.addIssue({
      code: "custom",
      message: `La durée ne peut pas dépasser ${MAX_TERM_MONTHS} mois (${MAX_TERM_MONTHS / 12} ans).`,
      path: ["termValue"],
    });
  } else if (value.interestOnlyMonths >= termMonths) {
    ctx.addIssue({
      code: "custom",
      message: DEFERRAL_MESSAGE,
      path: ["interestOnlyMonths"],
    });
  }

  if (value.insuranceMode === "FIXED_MONTHLY" && value.insuranceMonthlyAmount === null) {
    ctx.addIssue({
      code: "custom",
      message: INSURANCE_AMOUNT_MESSAGE,
      path: ["insuranceMonthlyAmount"],
    });
  }

  if (
    (value.insuranceMode === "RATE_OF_PRINCIPAL" ||
      value.insuranceMode === "RATE_OF_BALANCE") &&
    value.insuranceRate === null
  ) {
    ctx.addIssue({
      code: "custom",
      message: INSURANCE_RATE_MESSAGE,
      path: ["insuranceRate"],
    });
  }
});

export type LoanSimulationInput = z.input<typeof loanSimulationInputSchema>;
export type ValidatedLoanSimulationInput = z.output<typeof loanSimulationInputSchema>;

/** Engine field names mapped back to the form's field names. */
export function simulationFieldName(field: string): string {
  if (field === "termMonths") {
    return "termValue";
  }
  if (field === "firstDueDate") {
    return "firstDueMonth";
  }
  return field;
}

/** Length in months from the value and its unit. */
export function termMonthsOf(termValue: number, termUnit: TermUnit): number {
  return termUnit === "YEARS" ? termValue * 12 : termValue;
}

/** The first day of the `YYYY-MM` month, at UTC midnight; it anchors the due-date months. */
export function firstDueDateOf(firstDueMonth: string): Date {
  const { year, month } = parseMonthKey(firstDueMonth);
  return new Date(Date.UTC(year, month - 1, 1));
}

/** Turns validated simulation values into the engine's terms. */
export function toLoanTerms(values: ValidatedLoanSimulationInput): LoanTerms {
  const insurance = normaliseInsuranceFields({
    insuranceMode: values.insuranceMode,
    insuranceMonthlyAmount: values.insuranceMonthlyAmount,
    insuranceRate: values.insuranceRate,
  });

  return {
    initialPrincipal: values.initialPrincipal,
    annualRate: values.annualRate,
    termMonths: termMonthsOf(values.termValue, values.termUnit),
    firstDueDate: firstDueDateOf(values.firstDueMonth),
    paymentDay: values.paymentDay,
    interestOnlyMonths: values.interestOnlyMonths,
    insuranceMode: values.insuranceMode,
    insuranceMonthlyAmount: insurance.insuranceMonthlyAmount,
    insuranceRate: insurance.insuranceRate,
    fees: values.fees,
    currency: values.currency,
  };
}

function rateInputValue(rate: Decimal): string {
  return rate.toFixed(4).replace(/\.?0+$/, "");
}

/**
 * Plain values pre-filling the registry's loan creation form (#161 / M21-01).
 *
 * `id` is empty: the form is the creation form, and nothing is written until its own
 * submit. The first due date carries the clamped payment day so the form's date and
 * day fields agree with the simulated schedule.
 */
export function toLoanFormPrefill(
  terms: LoanTerms,
  values: Pick<ValidatedLoanSimulationInput, "lender" | "purpose" | "propertyId">,
): LoanFormValues {
  const year = terms.firstDueDate.getUTCFullYear();
  const month = terms.firstDueDate.getUTCMonth() + 1;
  const firstDueDate = new Date(
    Date.UTC(year, month - 1, clampPaymentDay(year, month, terms.paymentDay)),
  );

  return {
    id: "",
    label: "",
    lender: values.lender ?? "",
    notes: "",
    purpose: values.purpose as LoanPurpose,
    currency: terms.currency,
    initialPrincipal: terms.initialPrincipal.toFixed(2),
    annualRate: rateInputValue(terms.annualRate),
    termMonths: String(terms.termMonths),
    startDate: "",
    firstDueDate: toDateOnlyString(firstDueDate),
    paymentDay: String(terms.paymentDay),
    interestOnlyMonths: String(terms.interestOnlyMonths),
    insuranceMode: terms.insuranceMode,
    insuranceMonthlyAmount:
      terms.insuranceMonthlyAmount === null ? "" : terms.insuranceMonthlyAmount.toFixed(2),
    insuranceRate: terms.insuranceRate === null ? "" : rateInputValue(terms.insuranceRate),
    fees: terms.fees.toFixed(2),
    propertyId: values.propertyId ?? "",
    outstandingBalance: "",
    balanceAsOf: "",
  };
}
