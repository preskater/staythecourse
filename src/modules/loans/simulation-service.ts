import { findProperty } from "@/modules/real-estate/repository";
import {
  InvalidLoanTermsError,
  amortiseLoan,
  type AmortisationSchedule,
  type LoanTerms,
} from "./amortisation";
import type { LoanFormValues } from "./domain";
import {
  toLoanFormPrefill,
  toLoanTerms,
  type ValidatedLoanSimulationInput,
} from "./simulation";

/**
 * Server-side assembly of a loan simulation (M21-04).
 *
 * The action stays thin; this module re-reads the optional property inside the
 * session's workspace, converts the validated strings to engine terms and runs the
 * pure amortisation engine. It reads no ledger and writes nothing: no loan, no
 * transaction, no snapshot, no audit row. The affordability verdict belongs to
 * M21-05.
 */

export type LoanSimulationRefusal = { ok: false; field: string; message: string };

export type LoanSimulationOutcome =
  | {
      ok: true;
      terms: LoanTerms;
      schedule: AmortisationSchedule;
      prefill: LoanFormValues;
    }
  | LoanSimulationRefusal;

/** Engine field names mapped back to the form's field names. */
const FIELD_NAMES: Record<string, string> = {
  termMonths: "termValue",
  firstDueDate: "firstDueMonth",
};

export async function runLoanSimulation(input: {
  workspaceId: string;
  canLinkProperty: boolean;
  values: ValidatedLoanSimulationInput;
}): Promise<LoanSimulationOutcome> {
  const { values } = input;

  if (values.propertyId !== null) {
    if (!input.canLinkProperty) {
      return {
        ok: false,
        field: "propertyId",
        message:
          "Le module Immobilier doit être actif dans cet espace pour lier un bien à un prêt.",
      };
    }

    const property = await findProperty(input.workspaceId, values.propertyId);
    if (!property) {
      return {
        ok: false,
        field: "propertyId",
        message: "Bien introuvable dans cet espace : choisissez un bien existant.",
      };
    }
  }

  const terms = toLoanTerms(values);

  try {
    const schedule = amortiseLoan(terms);
    return {
      ok: true,
      terms,
      schedule,
      prefill: toLoanFormPrefill(terms, values),
    };
  } catch (error) {
    if (error instanceof InvalidLoanTermsError) {
      const issue = error.issues[0];
      return {
        ok: false,
        field: FIELD_NAMES[issue.field] ?? issue.field,
        message: issue.message,
      };
    }
    throw error;
  }
}
