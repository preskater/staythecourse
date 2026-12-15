"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import {
  invalidResult,
  rejectedResult,
  type ActionResult,
} from "@/lib/actions";
import { requireModule } from "@/lib/auth/guard";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { hasPermission } from "@/modules/identity/permissions";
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
  synchroniseBankConnection,
  type BankSyncResult,
} from "@/modules/bank/sync";
import {
  BANK_RETURN_PATH,
  bankAccountMappingSchema,
  isBankOwnerAllowed,
} from "@/modules/bank/domain";
import {
  deleteBankConnectionRecord,
  getBankDeletionImpact,
} from "@/modules/bank/repository";

/**
 * Server Actions for the bank connection lifecycle (M20-02).
 *
 * Each action starts from `requireModule("budget", …-financial)`: the session, the
 * active workspace and the financial permission are checked server-side. The connection
 * lifecycle (start, reauthorize, disconnect) also requires `manage-credentials`; the
 * personal-workspace scope is checked by `isBankOwnerAllowed`. The connection is re-read
 * with the workspace scope inside the service: the browser cannot name another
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
  const user = await requireModule("budget", "read-financial");

  if (!isBankOwnerAllowed(user.workspace)) {
    notFound();
  }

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
  const user = await requireModule("budget", "write-financial");

  if (!isBankOwnerAllowed(user.workspace) || !hasPermission(user.workspace, "manage-credentials")) {
    notFound();
  }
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
  const user = await requireModule("budget", "write-financial");

  if (!isBankOwnerAllowed(user.workspace) || !hasPermission(user.workspace, "manage-credentials")) {
    notFound();
  }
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
  const user = await requireModule("budget", "write-financial");

  if (!isBankOwnerAllowed(user.workspace) || !hasPermission(user.workspace, "manage-credentials")) {
    notFound();
  }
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
  const user = await requireModule("budget", "write-financial");

  if (!isBankOwnerAllowed(user.workspace)) {
    notFound();
  }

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
  const user = await requireModule("budget", "write-financial");

  if (!isBankOwnerAllowed(user.workspace)) {
    notFound();
  }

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

function syncNoticeKey(result: BankSyncResult): string {
  if (result.status === "SYNCHRONISED") {
    return "sync_ok";
  }
  if (result.status === "PARTIAL") {
    return "sync_partial";
  }
  if (result.status === "FAILED") {
    return "sync_error";
  }

  switch (result.reason) {
    case "NOT_FOUND":
      return "sync_not_found";
    case "NOT_CONNECTED":
      return "sync_not_connected";
    case "REAUTH_REQUIRED":
      return "sync_reauth_required";
    case "NO_MAPPING":
      return "sync_no_mapping";
    case "SKIPPED_RUNNING":
      return "sync_running";
    case "NOT_CONFIGURED":
      return "sync_not_configured";
    case "IDENTITY_UNREADABLE":
      return "sync_identity_unreadable";
    case "DAILY_LIMIT":
      return "sync_daily_limit";
    case "REFRESH_COOLDOWN":
      return "sync_refresh_cooldown";
  }
}

/** Manual refresh. The service applies the cooldown and the daily provider cap. */
export async function syncBankConnectionAction(formData: FormData): Promise<void> {
  const user = await requireModule("budget", "write-financial");

  if (!isBankOwnerAllowed(user.workspace)) {
    notFound();
  }
  const connectionId = connectionIdSchema.safeParse(formData.get("connectionId"));

  if (!connectionId.success) {
    redirect(`${BANK_RETURN_PATH}?bank=sync_invalid`);
  }

  const result = await synchroniseBankConnection({
    workspaceId: user.workspace.id,
    connectionId: connectionId.data,
    dependencies: { trigger: "manual", actorId: user.id },
  });

  revalidatePath(BANK_RETURN_PATH);
  redirect(`${BANK_RETURN_PATH}?bank=${syncNoticeKey(result)}`);
}

/**
 * Deletes one bank connection (M18-05): revokes at finAPI when a provider connection
 * exists, clears the local identity and deletes the row with its links and states.
 * Imported transactions stay on their internal accounts. Impact is re-computed
 * server-side; the preview page is not the boundary.
 */
export async function deleteBankConnectionAction(formData: FormData): Promise<void> {
  const user = await requireModule("budget", "write-financial");

  if (!isBankOwnerAllowed(user.workspace) || !hasPermission(user.workspace, "manage-credentials")) {
    notFound();
  }

  const connectionId = connectionIdSchema.safeParse(formData.get("connectionId"));
  if (!connectionId.success) {
    redirect(`${BANK_RETURN_PATH}?bank=invalid`);
  }

  const previewPath = `/budget/bank/${encodeURIComponent(connectionId.data)}/delete`;
  if (formData.get("confirm") !== "yes") {
    redirect(`${previewPath}?status=unconfirmed`);
  }

  const impact = await getBankDeletionImpact(user.workspace.id, connectionId.data);
  if (!impact) {
    redirect(`${BANK_RETURN_PATH}?bank=not_found`);
  }

  if (impact.connection.status !== "DISCONNECTED") {
    const revocation = await disconnectBankConnection({
      workspaceId: user.workspace.id,
      userId: user.id,
      connectionId: connectionId.data,
    });
    if (revocation.status === "error") {
      redirect(`${previewPath}?status=revoke_failed`);
    }
  }

  const deleted = await deleteBankConnectionRecord({
    workspaceId: user.workspace.id,
    connectionId: connectionId.data,
  });
  if (!deleted) {
    redirect(`${BANK_RETURN_PATH}?bank=not_found`);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "bank.delete",
    entityType: "BANK_CONNECTION",
    entityId: connectionId.data,
    outcome: "SUCCESS",
    metadata: {
      bank_status: impact.connection.status,
      account_links: impact.deleted.accountLinks,
      authorization_states: impact.deleted.authorizationStates,
      imported_transactions: impact.kept.importedTransactions,
      revoked: impact.willRevokeAtProvider,
    },
  });

  revalidatePath(BANK_RETURN_PATH);
  redirect(`${BANK_RETURN_PATH}?bank=deleted`);
}
