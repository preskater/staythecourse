"use server";

import { revalidatePath } from "next/cache";
import {
  invalidResult,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  unbilledDecisionInputSchema,
  type UnbilledAction,
} from "@/modules/micro-business/unbilled";
import { createUnbilledDecision } from "@/modules/micro-business/unbilled.repository";
import { requireBusinessManager } from "./manager-guard";

/**
 * Write Server Actions for unbilled completed work (M15-05).
 *
 * Append-only decisions: link a manual invoice, dismiss with a mandatory reason, or
 * save a draft billing action. Nothing here writes to revenue, a quote or a provider:
 * a draft is a recorded label suggestion, never an invoice. The repository re-checks
 * that the project and the linked invoice belong to the workspace and that the invoice
 * is a manual invoice of the same project. Identifiers, month and currency only reach
 * the audit trail — never the reason.
 */

const PAGE = "/micro-business/unbilled";

const AUDIT_ACTION: Record<UnbilledAction, "unbilled.link_invoice" | "unbilled.dismiss" | "unbilled.draft"> = {
  LINK_INVOICE: "unbilled.link_invoice",
  DISMISS: "unbilled.dismiss",
  DRAFT_BILLING: "unbilled.draft",
};

const SUCCESS_MESSAGE: Record<UnbilledAction, string> = {
  LINK_INVOICE: "Facture rattachée à cette période.",
  DISMISS: "Période écartée : la justification est enregistrée.",
  DRAFT_BILLING: "Brouillon d'action de facturation enregistré — aucune facture n'a été créée.",
};

const PROJECT_NOT_FOUND = "Projet introuvable : il a peut-être été supprimé.";
const PROJECT_NOT_BILLABLE =
  "Ce projet n'est pas facturable : aucune décision de facturation ne peut être enregistrée.";
const INVOICE_NOT_FOUND =
  "Facture introuvable pour ce projet : choisissez une facture manuelle du même projet.";

export async function recordUnbilledDecisionAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  const parsed = unbilledDecisionInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;
  let result;
  try {
    result = await createUnbilledDecision({
      workspaceId: guard.user.workspace.id,
      projectId: input.projectId,
      periodMonth: input.periodMonth,
      action: input.action,
      invoiceId: input.action === "LINK_INVOICE" ? input.invoiceId : null,
      reason: input.action === "DISMISS" ? input.reason : null,
      createdBy: guard.user.id,
    });
  } catch (error) {
    return unexpectedResult("recordUnbilledDecision", error);
  }

  if (result.status === "project_not_found") {
    return rejectedResult("projectId", PROJECT_NOT_FOUND);
  }
  if (result.status === "project_not_billable") {
    return rejectedResult("projectId", PROJECT_NOT_BILLABLE);
  }
  if (result.status === "invoice_not_found") {
    return rejectedResult("invoiceId", INVOICE_NOT_FOUND);
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: AUDIT_ACTION[input.action],
    entityType: "UNBILLED_WORK",
    entityId: result.id,
    outcome: "SUCCESS",
    metadata: {
      projectId: input.projectId,
      periodMonth: input.periodMonth,
      ...(input.action === "LINK_INVOICE" ? { invoiceId: input.invoiceId } : {}),
    },
  });

  revalidatePath(PAGE);
  return { status: "ok", message: SUCCESS_MESSAGE[input.action] };
}
