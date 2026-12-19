"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  invalidResult,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  confirmBillingSuggestion,
  dismissBillingSuggestion,
} from "@/modules/micro-business/billing-matching.repository";
import { requireBusinessManager } from "./manager-guard";

/**
 * Server Actions for invoice-to-project matching (M16-03).
 *
 * Owner and admins only. Every identifier comes from the browser, so the repository
 * re-checks it inside the workspace and recomputes the suggestion before deciding; a
 * stale, forged or ambiguous candidate is refused. Each human decision is audited and
 * recorded in `BillingInvoiceMatchDecision`.
 */

const PAGE = "/micro-business/matching";

const schema = z.object({
  invoiceId: z.string().trim().min(1, "Facture manquante.").max(64),
  projectId: z.string().trim().min(1, "Projet manquant.").max(64),
});

const MESSAGES = {
  not_found: "Facture importée introuvable : elle a peut-être été supprimée.",
  already_matched: "Cette facture est déjà rattachée à un projet : rechargez la page.",
  not_suggested: "Cette suggestion n'est plus valable : rechargez la page.",
} as const;

function refusalMessage(status: "not_found" | "already_matched" | "not_suggested"): string {
  return MESSAGES[status];
}

export async function confirmBillingSuggestionAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) return guard.refusal;

  const parsed = schema.safeParse(values);
  if (!parsed.success) return invalidResult(parsed.error);

  let outcome;
  try {
    outcome = await confirmBillingSuggestion(guard.user.workspace.id, guard.user.id, parsed.data);
  } catch (error) {
    return unexpectedResult("confirmBillingSuggestion", error);
  }

  if (outcome.status === "not_found" || outcome.status === "already_matched") {
    return rejectedResult("invoiceId", refusalMessage(outcome.status));
  }
  if (outcome.status === "not_suggested") {
    return rejectedResult("projectId", refusalMessage(outcome.status));
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "billing_match.confirm",
    entityType: "BILLING_INVOICE",
    entityId: parsed.data.invoiceId,
    outcome: "SUCCESS",
    metadata: { projectId: parsed.data.projectId },
  });

  revalidatePath(PAGE);
  return { status: "ok", message: "Facture rattachée au projet." };
}

export async function dismissBillingSuggestionAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) return guard.refusal;

  const parsed = schema.safeParse(values);
  if (!parsed.success) return invalidResult(parsed.error);

  let outcome;
  try {
    outcome = await dismissBillingSuggestion(guard.user.workspace.id, guard.user.id, parsed.data);
  } catch (error) {
    return unexpectedResult("dismissBillingSuggestion", error);
  }

  if (outcome.status === "not_found" || outcome.status === "already_matched") {
    return rejectedResult("invoiceId", refusalMessage(outcome.status));
  }
  if (outcome.status === "not_suggested") {
    return rejectedResult("projectId", refusalMessage(outcome.status));
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "billing_match.dismiss",
    entityType: "BILLING_INVOICE",
    entityId: parsed.data.invoiceId,
    outcome: "SUCCESS",
    metadata: { projectId: parsed.data.projectId },
  });

  revalidatePath(PAGE);
  return { status: "ok", message: "Suggestion écartée." };
}
