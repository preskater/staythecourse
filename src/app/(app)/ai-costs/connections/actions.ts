"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireModule } from "@/lib/auth/guard";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  aiConnectionIdSchema,
  aiConnectionInputSchema,
  connectAiProvider,
  revalidateAiConnection,
  revokeAiConnection,
} from "@/modules/ai-costs/connections";
import {
  deleteAiConnection,
  getAiConnectionDeletionImpact,
} from "@/modules/ai-costs/connections.repository";

/**
 * Server Actions of the AI provider connections (M11-05).
 *
 * Each action re-checks the session, the module and the credential permission on the
 * server (M18-01), and only looks connections up inside the signed-in workspace. The
 * secret travels once, in the form body; it is never put in a redirect URL, a return
 * value or a log.
 */

const PAGE = "/ai-costs/connections";

async function guard() {
  const user = await requireModule("ai-costs", "manage-credentials");
  return { workspaceId: user.workspace.id, actorId: user.id };
}

function done(params: Record<string, string>): never {
  revalidatePath(PAGE);
  redirect(`${PAGE}?${new URLSearchParams(params).toString()}`);
}

export async function connectAiProviderAction(formData: FormData): Promise<void> {
  const actor = await guard();
  const parsed = aiConnectionInputSchema.safeParse({
    provider: formData.get("provider"),
    secret: formData.get("secret"),
  });
  if (!parsed.success) done({ status: "invalid" });

  const outcome = await connectAiProvider({ ...actor, ...parsed.data });
  done(outcome.status === "rejected" ? { status: "rejected", code: outcome.code } : { status: outcome.status });
}

export async function revalidateAiConnectionAction(formData: FormData): Promise<void> {
  const actor = await guard();
  const connectionId = aiConnectionIdSchema.safeParse(formData.get("connectionId"));
  if (!connectionId.success) done({ status: "not_found" });

  const outcome = await revalidateAiConnection({ ...actor, connectionId: connectionId.data });
  done("code" in outcome ? { status: outcome.status, code: outcome.code } : { status: outcome.status });
}

export async function revokeAiConnectionAction(formData: FormData): Promise<void> {
  const actor = await guard();
  const connectionId = aiConnectionIdSchema.safeParse(formData.get("connectionId"));
  if (!connectionId.success) done({ status: "not_found" });
  // Destroying a secret is not undoable: the form asks for an explicit confirmation.
  if (formData.get("confirm") !== "yes") done({ status: "unconfirmed" });

  const outcome = await revokeAiConnection({ ...actor, connectionId: connectionId.data });
  done({ status: outcome.status });
}

/**
 * Revokes the stored credential (through the M11-05 path) then deletes the connection
 * row. The impact is re-computed server-side; imported cost and usage lines stay.
 */
export async function deleteAiConnectionAction(formData: FormData): Promise<void> {
  const actor = await guard();
  const connectionId = aiConnectionIdSchema.safeParse(formData.get("connectionId"));
  if (!connectionId.success) done({ status: "not_found" });

  const previewPath = `${PAGE}/${encodeURIComponent(connectionId.data)}/delete`;
  if (formData.get("confirm") !== "yes") {
    revalidatePath(PAGE);
    redirect(`${previewPath}?status=unconfirmed`);
  }

  const impact = await getAiConnectionDeletionImpact(actor.workspaceId, connectionId.data);
  if (!impact) done({ status: "not_found" });

  if (impact.connection.status !== "REVOKED" || impact.connection.hasCredential) {
    try {
      const outcome = await revokeAiConnection({
        ...actor,
        connectionId: connectionId.data,
      });
      if (outcome.status !== "revoked") done({ status: outcome.status });
    } catch {
      done({ status: "error" });
    }
  }

  const deleted = await deleteAiConnection(actor.workspaceId, connectionId.data);
  if (!deleted) done({ status: "not_found" });

  await recordAuditEventSafely({
    workspaceId: actor.workspaceId,
    actorId: actor.actorId,
    action: "ai_connection.delete",
    entityType: "INTEGRATION",
    entityId: connectionId.data,
    outcome: "SUCCESS",
    metadata: {
      kind: "ai_provider",
      provider: impact.connection.provider,
      cost_lines: impact.kept.costLines,
      usage_lines: impact.kept.usageLines,
    },
  });

  revalidatePath(PAGE);
  redirect(`${PAGE}?status=deleted`);
}
