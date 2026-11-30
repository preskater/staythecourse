"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  invalidResult,
  rejectedResult,
  type ActionResult,
} from "@/lib/actions";
import { requireModule } from "@/lib/auth/guard";
import {
  disconnectBankConnection,
  mapBankAccount,
  searchBanks,
  startConnectionAuthorization,
  startReauthorization,
  unmapBankAccount,
  type BankSearchResult,
} from "@/modules/bank/connection-service";
import {
  BANK_RETURN_PATH,
  bankAccountMappingSchema,
} from "@/modules/bank/domain";

/**
 * Server Actions for the bank connection lifecycle (M20-02).
 *
 * Each action starts from `requireModule("budget", "write")`: the session, the active
 * workspace and the budget entitlement are checked server-side, and the connection is
 * re-read with the workspace scope inside the service. The browser cannot name another
 * workspace or connection.
 */

const bankIdSchema = z.string().trim().min(1).max(64);
const connectionIdSchema = z.string().trim().min(1).max(128);
const linkIdSchema = z.string().trim().min(1).max(128);
const bankSearchQuerySchema = z
  .string()
  .trim()
  .min(2, "Saisissez au moins deux caractères.")
  .max(80);

export async function searchBanksAction(query: unknown): Promise<BankSearchResult> {
  await requireModule("budget", "read");

  const parsed = bankSearchQuerySchema.safeParse(query);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Saisissez au moins deux caractères pour rechercher une banque.",
    };
  }

  return searchBanks(parsed.data);
}

export async function startBankConnectionAction(formData: FormData): Promise<void> {
  const user = await requireModule("budget", "write");
  const bankId = bankIdSchema.safeParse(formData.get("bankId"));

  if (!bankId.success) {
    redirect(`${BANK_RETURN_PATH}?bank=invalid`);
  }

  const result = await startConnectionAuthorization({
    workspaceId: user.workspace.id,
    userId: user.id,
    sessionId: user.sessionId,
    bankId: bankId.data,
  });

  if (result.status === "error") {
    redirect(`${BANK_RETURN_PATH}?bank=error`);
  }

  // The hosted form is on finAPI's origin; the browser leaves the application here.
  redirect(result.url);
}

export async function reauthorizeBankConnectionAction(
  formData: FormData,
): Promise<void> {
  const user = await requireModule("budget", "write");
  const connectionId = connectionIdSchema.safeParse(formData.get("connectionId"));

  if (!connectionId.success) {
    redirect(`${BANK_RETURN_PATH}?bank=invalid`);
  }

  const result = await startReauthorization({
    workspaceId: user.workspace.id,
    userId: user.id,
    sessionId: user.sessionId,
    connectionId: connectionId.data,
  });

  if (result.status === "error") {
    redirect(`${BANK_RETURN_PATH}?bank=error`);
  }

  redirect(result.url);
}

export async function disconnectBankConnectionAction(
  formData: FormData,
): Promise<void> {
  const user = await requireModule("budget", "write");
  const connectionId = connectionIdSchema.safeParse(formData.get("connectionId"));

  if (!connectionId.success) {
    redirect(`${BANK_RETURN_PATH}?bank=invalid`);
  }

  const result = await disconnectBankConnection({
    workspaceId: user.workspace.id,
    userId: user.id,
    connectionId: connectionId.data,
  });

  revalidatePath(BANK_RETURN_PATH);

  if (result.status === "error") {
    redirect(`${BANK_RETURN_PATH}?bank=error`);
  }

  redirect(`${BANK_RETURN_PATH}?bank=disconnected`);
}

/** Links one external account to an existing or newly created internal account. */
export async function mapBankAccountAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = bankAccountMappingSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const result = await mapBankAccount({
    ...parsed.data,
    workspaceId: user.workspace.id,
    userId: user.id,
  });

  if (result.status === "ok") {
    revalidatePath(BANK_RETURN_PATH);
  }

  return result;
}

/** Removes the mapping only; imported transactions stay on the internal account. */
export async function unmapBankAccountAction(linkId: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = linkIdSchema.safeParse(linkId);
  if (!parsed.success) {
    return rejectedResult("linkId", "Lien introuvable.");
  }

  const result = await unmapBankAccount({
    workspaceId: user.workspace.id,
    userId: user.id,
    linkId: parsed.data,
  });

  if (result.status === "ok") {
    revalidatePath(BANK_RETURN_PATH);
  }

  return result;
}
