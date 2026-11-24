"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireModule } from "@/lib/auth/guard";
import {
  disconnectBankConnection,
  startConnectionAuthorization,
  startReauthorization,
} from "@/modules/bank/connection-service";
import { BANK_RETURN_PATH } from "@/modules/bank/domain";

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
