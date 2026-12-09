"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  invalidResult,
  isUniqueConstraintError,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { DEFAULT_TIME_ZONE, todayDateOnly } from "@/lib/dates";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  addMonthsClamped,
  counterAdvanceFor,
  quoteInputSchema,
  type QuoteSaveInput,
} from "@/modules/micro-business/quotes";
import {
  createPaymentAccount,
  createQuote,
  deletePaymentAccount,
  deleteQuote,
  duplicateQuote,
  findPaymentAccount,
  getSellerSetting,
  updatePaymentAccount,
  updateQuote,
  updateSellerSetting,
} from "@/modules/micro-business/repository";
import {
  numberingOf,
  paymentAccountInputSchema,
  paymentAccountUpdateSchema,
  sellerSettingInputSchema,
  type PaymentAccountWriteInput,
} from "@/modules/micro-business/seller-settings";
import { requireBusinessManager } from "./manager-guard";

/**
 * Server Actions for quotes and the seller settings (M10-04).
 *
 * The number is allocated server-side: the editor never decides the sequence. A
 * manually typed number is used as-is, and when it carries a higher sequence the
 * counter moves up to it (`counterAdvance`) so the next automatic number cannot
 * collide. Autosave is the same write as a manual save, without an audit entry.
 *
 * ponytail: autosave assumes a single writer; two tabs editing the same draft would
 * let the last save win. The app is single-owner by default; add a version column if
 * concurrent editing becomes real.
 */

const QUOTE_NOT_FOUND = "Devis introuvable : il a peut-être été supprimé.";
const CLIENT_NOT_FOUND = "Client introuvable : il a peut-être été supprimé.";
const ACCOUNT_NOT_FOUND = "Compte bancaire introuvable : il a peut-être été supprimé.";
const DUPLICATE_ACCOUNT = "Un autre compte porte déjà ce nom.";
const DUPLICATE_NUMBER = "Ce numéro de devis existe déjà dans l'espace.";
const SETTINGS_MISSING =
  "Renseignez d'abord les paramètres de l'émetteur (nom, adresse, coordonnées) avant de créer un devis.";

const quoteIdSchema = z.object({
  id: z.string().trim().min(1, "Identifiant manquant."),
});

function refreshQuotePages(quoteId?: string): void {
  revalidatePath("/micro-business/estimates");
  if (quoteId) {
    revalidatePath(`/micro-business/estimates/${quoteId}`);
  }
}

/** The counter move for a manually typed number, or `null` for an automatic one. */
async function counterAdvanceOf(
  workspaceId: string,
  input: QuoteSaveInput,
): Promise<number | null> {
  if (input.number === null) {
    return null;
  }

  const setting = await getSellerSetting(workspaceId);
  if (!setting) {
    return null;
  }

  return counterAdvanceFor(
    numberingOf(setting),
    input.number,
    input.issueDate.getUTCFullYear(),
  );
}

async function writeQuote(
  values: unknown,
  options: { audit: boolean },
): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  // The identifier and the counter-offer travel with the same payload but are not part
  // of the document. Absent `bumpCounter` means "offer accepted": a custom number ahead
  // of the counter should not leave the next automatic number on a collision course.
  const raw = (values ?? {}) as { id?: unknown; bumpCounter?: unknown };
  const quoteId = typeof raw.id === "string" && raw.id !== "" ? raw.id : null;
  const acceptCounterMove = raw.bumpCounter !== false;

  const parsed = quoteInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;
  const workspaceId = guard.user.workspace.id;
  const counterAdvance = acceptCounterMove
    ? await counterAdvanceOf(workspaceId, input)
    : null;

  try {
    if (quoteId) {
      const outcome = await updateQuote({
        workspaceId,
        id: quoteId,
        clientId: input.clientId,
        number: input.number,
        issueDate: input.issueDate,
        expiryDate: input.expiryDate,
        saleType: input.saleType,
        status: input.status,
        specialMention: input.specialMention,
        latePenalties: input.latePenalties,
        recoveryFee: input.recoveryFee,
        discountText: input.discountText,
        paymentMethod: input.paymentMethod,
        paymentAccountId: input.paymentAccountId,
        lines: input.lines,
        counterAdvance,
      });

      if (outcome.status === "not_found") {
        return rejectedResult("id", QUOTE_NOT_FOUND);
      }
      if (outcome.status === "client_not_found") {
        return rejectedResult("clientId", CLIENT_NOT_FOUND);
      }
      if (outcome.status === "account_not_found") {
        return rejectedResult("paymentAccountId", ACCOUNT_NOT_FOUND);
      }

      if (options.audit) {
        await recordAuditEventSafely({
          workspaceId,
          actorId: guard.user.id,
          action: "quote.update",
          entityType: "QUOTE",
          entityId: quoteId,
          outcome: "SUCCESS",
          metadata: { lines: input.lines.length, status: input.status },
        });
      }
      refreshQuotePages(quoteId);

      return { status: "ok", data: { id: quoteId, number: outcome.number } };
    }

    const outcome = await createQuote({
      workspaceId,
      clientId: input.clientId,
      number: input.number,
      issueDate: input.issueDate,
      expiryDate: input.expiryDate,
      saleType: input.saleType,
      status: input.status,
      specialMention: input.specialMention,
      latePenalties: input.latePenalties,
      recoveryFee: input.recoveryFee,
      discountText: input.discountText,
      paymentMethod: input.paymentMethod,
      paymentAccountId: input.paymentAccountId,
      lines: input.lines,
      counterAdvance,
    });

    if (outcome.status === "client_not_found") {
      return rejectedResult("clientId", CLIENT_NOT_FOUND);
    }
    if (outcome.status === "account_not_found") {
      return rejectedResult("paymentAccountId", ACCOUNT_NOT_FOUND);
    }
    if (outcome.status === "settings_missing") {
      return { status: "error", message: SETTINGS_MISSING };
    }

    await recordAuditEventSafely({
      workspaceId,
      actorId: guard.user.id,
      action: "quote.create",
      entityType: "QUOTE",
      entityId: outcome.id,
      outcome: "SUCCESS",
      metadata: { lines: input.lines.length, status: input.status },
    });
    refreshQuotePages(outcome.id);

    return { status: "ok", data: { id: outcome.id, number: outcome.number } };
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return rejectedResult("number", DUPLICATE_NUMBER);
    }

    return unexpectedResult(quoteId ? "updateQuote" : "createQuote", error);
  }
}

/** Manual save (button): audited. */
export async function saveQuoteAction(values: unknown): Promise<ActionResult> {
  return writeQuote(values, { audit: true });
}

/** Draft autosave: the same write, without an audit entry for every keystroke. */
export async function autosaveQuoteAction(values: unknown): Promise<ActionResult> {
  const rawId = (values as { id?: unknown } | null)?.id;
  if (typeof rawId !== "string" || rawId === "") {
    return { status: "error", message: "Enregistrez le brouillon avant l'enregistrement automatique." };
  }

  return writeQuote(values, { audit: false });
}

export async function deleteQuoteAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  const parsed = quoteIdSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const deleted = await deleteQuote(guard.user.workspace.id, parsed.data.id);
  if (!deleted) {
    return rejectedResult("id", QUOTE_NOT_FOUND);
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "quote.delete",
    entityType: "QUOTE",
    entityId: parsed.data.id,
    outcome: "SUCCESS",
  });
  refreshQuotePages();
  revalidatePath(`/micro-business/estimates/${parsed.data.id}`);

  return { status: "ok" };
}

export async function duplicateQuoteAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  const parsed = quoteIdSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const today = todayDateOnly(DEFAULT_TIME_ZONE);
  const outcome = await duplicateQuote({
    workspaceId: guard.user.workspace.id,
    id: parsed.data.id,
    issueDate: today,
    expiryDate: addMonthsClamped(today),
  });

  if (outcome.status === "not_found") {
    return rejectedResult("id", QUOTE_NOT_FOUND);
  }
  if (outcome.status === "settings_missing") {
    return { status: "error", message: SETTINGS_MISSING };
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "quote.duplicate",
    entityType: "QUOTE",
    entityId: outcome.id,
    outcome: "SUCCESS",
  });
  refreshQuotePages(outcome.id);

  return { status: "ok", data: { id: outcome.id, number: outcome.number } };
}

export async function saveSellerSettingsAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  const parsed = sellerSettingInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  if (parsed.data.defaultPaymentAccountId) {
    const account = await findPaymentAccount(
      guard.user.workspace.id,
      parsed.data.defaultPaymentAccountId,
    );
    if (!account) {
      return rejectedResult("defaultPaymentAccountId", ACCOUNT_NOT_FOUND);
    }
  }

  const year = todayDateOnly(DEFAULT_TIME_ZONE).getUTCFullYear();
  await updateSellerSetting(guard.user.workspace.id, {
    ...parsed.data,
    counterYear: year,
  });

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "quote.settings_write",
    entityType: "QUOTE_SETTINGS",
    entityId: null,
    outcome: "SUCCESS",
  });
  revalidatePath("/micro-business/settings");
  revalidatePath("/micro-business/estimates");
  revalidatePath("/micro-business/estimates/new");

  return { status: "ok" };
}

/** Creates or renames (and re-banks) one payment account of the workspace. */
export async function savePaymentAccountAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  const workspaceId = guard.user.workspace.id;
  const raw = (values ?? {}) as { id?: unknown };
  const accountId = typeof raw.id === "string" && raw.id !== "" ? raw.id : null;
  const schema = accountId ? paymentAccountUpdateSchema : paymentAccountInputSchema;
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    if (accountId) {
      const updated = await updatePaymentAccount(
        workspaceId,
        accountId,
        parsed.data as PaymentAccountWriteInput,
      );
      if (!updated) {
        return rejectedResult("id", ACCOUNT_NOT_FOUND);
      }
    } else {
      await createPaymentAccount({ workspaceId, ...parsed.data });
    }
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return rejectedResult("label", DUPLICATE_ACCOUNT);
    }

    return unexpectedResult("savePaymentAccount", error);
  }

  await recordAuditEventSafely({
    workspaceId,
    actorId: guard.user.id,
    action: "quote.settings_write",
    entityType: "QUOTE_SETTINGS",
    entityId: accountId,
    outcome: "SUCCESS",
  });
  revalidatePath("/micro-business/settings");
  revalidatePath("/micro-business/estimates/new");

  return { status: "ok" };
}

/** Deletes one account; quotes keep their snapshot and lose only the live link. */
export async function deletePaymentAccountAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  const parsed = quoteIdSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const deleted = await deletePaymentAccount(
    guard.user.workspace.id,
    parsed.data.id,
  );
  if (!deleted) {
    return rejectedResult("id", ACCOUNT_NOT_FOUND);
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "quote.settings_write",
    entityType: "QUOTE_SETTINGS",
    entityId: parsed.data.id,
    outcome: "SUCCESS",
  });
  revalidatePath("/micro-business/settings");
  revalidatePath("/micro-business/estimates/new");

  return { status: "ok" };
}
