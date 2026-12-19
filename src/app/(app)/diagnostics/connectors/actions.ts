"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { synchroniseConnection } from "@/jobs/sync";
import { requireModule } from "@/lib/auth/guard";
import { revalidateAiConnection } from "@/modules/ai-costs/connections";
import { isBankOwnerAllowed } from "@/modules/bank/domain";
import { synchroniseBankConnection } from "@/modules/bank/sync";
import { CONNECTOR_TYPES } from "@/modules/diagnostics/connectors";
import { canManageBusinessRecords } from "@/modules/identity/workspace";

/**
 * Retry actions of the connector diagnostics (M19-03).
 *
 * Each retry reuses the existing bounded flow and its module guard, and passes the
 * signed-in member as `actorId` so the flow's own audit entry
 * (`integration.sync`, `ai_connection.validate`, `bank.sync`) names the actor.
 * The redirect carries only a fixed status and an allowlisted skip code: never a
 * connection identifier, an error text or a secret.
 */

const PAGE = "/diagnostics/connectors";

const retryRequestSchema = z.object({
  connectorType: z.enum(CONNECTOR_TYPES),
  connectionId: z.string().trim().min(1).max(128),
});

const SAFE_SKIP_CODES = new Set([
  "NO_TOKEN",
  "NOT_FOUND",
  "REVOKED",
  "NOT_CONNECTED",
  "REAUTH_REQUIRED",
  "DAILY_LIMIT",
  "REFRESH_COOLDOWN",
  "SKIPPED_RUNNING",
  "NO_MAPPING",
  "NOT_CONFIGURED",
  "IDENTITY_UNREADABLE",
  "MODULE_DISABLED",
  "NOT_ENTITLED",
]);

function to(params: Record<string, string>): never {
  redirect(`${PAGE}?${new URLSearchParams(params).toString()}`);
}

function safeSkipCode(reason: string): string {
  return SAFE_SKIP_CODES.has(reason) ? reason : "SKIPPED";
}

export async function retryConnectorAction(formData: FormData): Promise<void> {
  const parsed = retryRequestSchema.safeParse({
    connectorType: formData.get("connectorType"),
    connectionId: formData.get("connectionId"),
  });
  if (!parsed.success) to({ status: "invalid" });

  switch (parsed.data.connectorType) {
    case "INTEGRATION": {
      const user = await requireModule("development", "write");
      const result = await synchroniseConnection(user.workspace.id, parsed.data.connectionId, {
        actorId: user.id,
      });
      revalidatePath(PAGE);
      if (result.status === "SYNCHRONISED") to({ status: "retry-ok" });
      if (result.status === "FAILED") to({ status: "retry-failed" });
      to({ status: "retry-skipped", code: safeSkipCode(result.reason) });
      return;
    }
    case "AI_PROVIDER": {
      const user = await requireModule("ai-costs", "write");
      if (!canManageBusinessRecords(user.workspace.role)) to({ status: "forbidden" });
      const result = await revalidateAiConnection({
        workspaceId: user.workspace.id,
        actorId: user.id,
        connectionId: parsed.data.connectionId,
      });
      revalidatePath(PAGE);
      if (result.status === "valid") to({ status: "retry-ok" });
      if (result.status === "invalid" || result.status === "unavailable") {
        to({ status: "retry-failed" });
      }
      to({
        status: "retry-skipped",
        code: result.status === "revoked" ? "REVOKED" : "NOT_FOUND",
      });
      return;
    }
    case "BANK": {
      const user = await requireModule("budget", "write");
      if (!isBankOwnerAllowed(user.workspace)) notFound();
      const result = await synchroniseBankConnection({
        workspaceId: user.workspace.id,
        connectionId: parsed.data.connectionId,
        dependencies: { trigger: "manual", actorId: user.id },
      });
      revalidatePath(PAGE);
      if (result.status === "SYNCHRONISED") to({ status: "retry-ok" });
      if (result.status === "PARTIAL" || result.status === "FAILED") {
        to({ status: "retry-failed" });
      }
      to({ status: "retry-skipped", code: safeSkipCode(result.reason) });
      return;
    }
  }
}
