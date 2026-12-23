"use server";

import { revalidatePath } from "next/cache";
import {
  invalidResult,
  isUniqueConstraintError,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { requireModule } from "@/lib/auth/guard";
import { recordIdInput } from "@/lib/validation";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { findTransaction } from "@/modules/budget/repository";
import { hasModule } from "@/modules/catalog/catalog";
import { viewerOf } from "@/modules/identity/scope";
import { runLoanAffordability } from "@/modules/loans/affordability-service";
import { loanInputSchema, loanUpdateSchema } from "@/modules/loans/domain";
import {
  serializeLoanSimulationResult,
  type SerializedLoanSimulationResult,
} from "@/modules/loans/loan-simulation-contract";
import {
  loanPaymentLinkInputSchema,
  loanPaymentUnlinkInputSchema,
  loanScheduleFor,
} from "@/modules/loans/reimbursement";
import { loanSimulationInputSchema } from "@/modules/loans/simulation";
import { runLoanSimulation } from "@/modules/loans/simulation-service";
import {
  createLoanPayment,
  deleteLoanPayment,
  findLoan,
  findLoanPayment,
  setLoanArchived,
} from "@/modules/loans/repository";
import {
  createLoanForWorkspace,
  updateLoanForWorkspace,
} from "@/modules/loans/service";

/**
 * Write Server Actions for the loan registry (M21-01).
 *
 * A Server Action is a public endpoint: every action starts from the budget module's
 * write permission, re-parses the payload with the shared schema, and re-reads every
 * identifier with the session's workspace scope. Linking a property additionally
 * requires the real-estate module to be active.
 *
 * The audit metadata carries safe codes only — currency and insurance mode — never a
 * purpose, an amount, a rate, a label, a lender or a note.
 */

const NOT_FOUND =
  "Prêt introuvable : il a peut-être été archivé ou supprimé entre-temps.";
const ARCHIVED_UPDATE_READ_ONLY =
  "Prêt archivé : restaurez-le avant de le modifier.";

function refreshLoans(): void {
  revalidatePath("/budget");
}

export async function createLoanAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = loanInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let created: { ok: true; id: string } | { ok: false; field: string; message: string };
  try {
    created = await createLoanForWorkspace({
      workspaceId: user.workspace.id,
      userId: user.id,
      values: parsed.data,
      canLinkProperty: hasModule(user.workspace, "real-estate"),
    });
  } catch (error) {
    return unexpectedResult("createLoan", error);
  }

  if (!created.ok) {
    return rejectedResult(created.field, created.message);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "loan.create",
    entityType: "LOAN",
    entityId: created.id,
    outcome: "SUCCESS",
    metadata: {
      currency: parsed.data.currency,
      insuranceMode: parsed.data.insuranceMode,
    },
  });

  refreshLoans();
  return { status: "ok" };
}

export async function updateLoanAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = loanUpdateSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const { id, ...fields } = parsed.data;

  try {
    // The identifier from the browser is a lookup key, not an authorisation.
    const existing = await findLoan(user.workspace.id, id);
    if (!existing) {
      return rejectedResult("id", NOT_FOUND);
    }
    if (existing.archived) {
      return rejectedResult("id", ARCHIVED_UPDATE_READ_ONLY);
    }

    const outcome = await updateLoanForWorkspace({
      workspaceId: user.workspace.id,
      loanId: existing.id,
      currentPropertyId: existing.propertyId,
      values: fields,
      canLinkProperty: hasModule(user.workspace, "real-estate"),
    });

    if (!outcome.ok) {
      return rejectedResult(outcome.field, outcome.message);
    }
  } catch (error) {
    return unexpectedResult("updateLoan", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "loan.update",
    entityType: "LOAN",
    entityId: id,
    outcome: "SUCCESS",
    metadata: {
      currency: fields.currency,
      insuranceMode: fields.insuranceMode,
      propertyLinked: fields.propertyId !== null,
    },
  });

  refreshLoans();
  return { status: "ok" };
}

export async function archiveLoanAction(values: unknown): Promise<ActionResult> {
  return setArchived(values, true);
}

export async function restoreLoanAction(values: unknown): Promise<ActionResult> {
  return setArchived(values, false);
}

async function setArchived(values: unknown, archived: boolean): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = recordIdInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const updated = await setLoanArchived(user.workspace.id, parsed.data.id, archived);
    if (!updated) {
      return rejectedResult("id", NOT_FOUND);
    }
  } catch (error) {
    return unexpectedResult(archived ? "archiveLoan" : "restoreLoan", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: archived ? "loan.archive" : "loan.restore",
    entityType: "LOAN",
    entityId: parsed.data.id,
    outcome: "SUCCESS",
  });

  refreshLoans();
  return {
    status: "ok",
    message: archived
      ? "Prêt archivé : il reste consultable dans l'historique et n'est plus proposé dans les formulaires."
      : "Prêt restauré : il est de nouveau proposé dans les formulaires.",
  };
}

const ARCHIVED_READ_ONLY =
  "Prêt archivé : sa fiche est en lecture seule, détachez ou rattachez un paiement après restauration.";
const LINK_NOT_FOUND =
  "Paiement rattaché introuvable : il a peut-être déjà été détaché entre-temps.";

function refreshLoanDetail(loanId: string): void {
  revalidatePath(`/budget/loans/${loanId}`);
  revalidatePath("/budget");
}

/**
 * Links a budget transaction to a scheduled instalment (M21-03).
 *
 * Every identifier is re-read in the session's workspace: the loan with the
 * workspace scope, the transaction through the viewer's visibility (its account
 * included). Only an outflow of the same currency can settle an instalment, the
 * schedule must be computable and the period must exist. The link writes a join row
 * only — no transaction is created, edited or deleted. The audit entry carries
 * identifiers only: no label, no amount, no account.
 */
export async function linkLoanPaymentAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = loanPaymentLinkInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const { loanId, transactionId, periodIndex } = parsed.data;

  try {
    const loan = await findLoan(user.workspace.id, loanId);
    if (!loan) {
      return rejectedResult("loanId", NOT_FOUND);
    }
    if (loan.archived) {
      return rejectedResult("loanId", ARCHIVED_READ_ONLY);
    }

    const transaction = await findTransaction(viewerOf(user), transactionId);
    if (!transaction) {
      return rejectedResult("transactionId", "Transaction introuvable dans cet espace.");
    }
    if (transaction.currency !== loan.currency) {
      return rejectedResult(
        "transactionId",
        `La transaction est en ${transaction.currency} alors que le prêt est en ${loan.currency} : aucune conversion n'est faite.`,
      );
    }
    if (!transaction.amount.lessThan(0)) {
      return rejectedResult(
        "transactionId",
        "Seule une sortie d'argent (montant négatif) peut être rattachée à une échéance de prêt.",
      );
    }

    const schedule = loanScheduleFor(loan);
    if (!schedule.ok) {
      return rejectedResult(
        "loanId",
        "L'échéancier de ce prêt n'est pas calculable : renseignez son taux, sa durée, sa première échéance et son assurance.",
      );
    }
    if (periodIndex >= schedule.schedule.periods.length) {
      return rejectedResult("periodIndex", "Échéance hors de l'échéancier du prêt.");
    }

    await createLoanPayment({ loanId: loan.id, transactionId: transaction.id, periodIndex });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return rejectedResult("transactionId", "Cette transaction est déjà rattachée à un prêt.");
    }
    // The loan or transaction vanished between the scoped lookup and the insert.
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2003") {
      return rejectedResult(
        "transactionId",
        "Transaction introuvable : elle a peut-être été supprimée entre-temps.",
      );
    }
    return unexpectedResult("linkLoanPayment", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "loan.payment_link",
    entityType: "LOAN",
    entityId: loanId,
    outcome: "SUCCESS",
    metadata: { transactionId, periodIndex },
  });

  refreshLoanDetail(loanId);
  return { status: "ok", message: "Paiement rattaché à l'échéance." };
}

/**
 * Detaches a payment from its loan: the join row is removed, the transaction stays
 * untouched in the budget and the period reopens. Scoped to the viewer's workspace
 * and readable transactions; an archived loan is read-only.
 */
export async function unlinkLoanPaymentAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = loanPaymentUnlinkInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const { loanId, paymentId } = parsed.data;
  let transactionId = "";
  let periodIndex: number | null = null;

  try {
    const loan = await findLoan(user.workspace.id, loanId);
    if (!loan) {
      return rejectedResult("loanId", NOT_FOUND);
    }
    if (loan.archived) {
      return rejectedResult("loanId", ARCHIVED_READ_ONLY);
    }

    const link = await findLoanPayment(viewerOf(user), loanId, paymentId);
    if (!link) {
      return rejectedResult("paymentId", LINK_NOT_FOUND);
    }

    const deleted = await deleteLoanPayment(viewerOf(user), { loanId, paymentId });
    if (!deleted) {
      return rejectedResult("paymentId", LINK_NOT_FOUND);
    }

    transactionId = link.transaction.id;
    periodIndex = link.periodIndex;
  } catch (error) {
    return unexpectedResult("unlinkLoanPayment", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "loan.payment_unlink",
    entityType: "LOAN",
    entityId: loanId,
    outcome: "SUCCESS",
    metadata: {
      paymentId,
      transactionId,
      ...(periodIndex === null ? {} : { periodIndex }),
    },
  });

  refreshLoanDetail(loanId);
  return {
    status: "ok",
    message: "Paiement détaché : la transaction reste enregistrée dans le budget.",
  };
}

export type LoanSimulationActionResult =
  | { status: "ok"; simulation: SerializedLoanSimulationResult }
  | Extract<ActionResult, { status: "invalid" | "error" }>;

/**
 * Read-only loan scenario (M21-04).
 *
 * Goes through the same authorisation and validation as a write because a Server
 * Action is a public endpoint, but writes no business row: no loan, no transaction, no
 * snapshot, and no path is revalidated. Any workspace id sent by the browser is ignored;
 * the session's workspace is used. On success it records one `loan.simulation` audit
 * entry with safe codes and counts only — no amount, rate, lender, purpose, label or
 * income figure.
 */
export async function simulateLoanAction(
  values: unknown,
): Promise<LoanSimulationActionResult> {
  const user = await requireModule("budget", "read");

  const parsed = loanSimulationInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error) as LoanSimulationActionResult;
  }

  try {
    const outcome = await runLoanSimulation({
      workspaceId: user.workspace.id,
      canLinkProperty: hasModule(user.workspace, "real-estate"),
      values: parsed.data,
    });

    if (!outcome.ok) {
      return rejectedResult(outcome.field, outcome.message) as LoanSimulationActionResult;
    }

    const affordability = await runLoanAffordability({
      viewer: viewerOf(user),
      terms: outcome.terms,
      schedule: outcome.schedule,
    });

    const simulation = serializeLoanSimulationResult({ ...outcome, affordability });

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "loan.simulation",
      entityType: "LOAN",
      outcome: "SUCCESS",
      metadata: {
        currency: outcome.terms.currency,
        insuranceMode: outcome.terms.insuranceMode,
        termMonths: outcome.terms.termMonths,
        verdict: affordability.verdict,
      },
    });

    return { status: "ok", simulation };
  } catch (error) {
    return unexpectedResult("simulateLoan", error) as LoanSimulationActionResult;
  }
}
