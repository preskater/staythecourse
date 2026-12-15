"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  invalidResult,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { requireUser, type SessionUser } from "@/lib/auth/guard";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { CONNECTION_CONSENT_KINDS } from "@/modules/privacy/domain";
import {
  deleteWorkspaceCapturedContent,
  setConnectionContentConsent,
  setWorkspaceContentConsent,
} from "@/modules/privacy/repository";
import {
  RETENTION_POLICY_KEYS,
  retentionDaysError,
} from "@/modules/retention/domain";
import { setRetentionPolicy } from "@/modules/retention/repository";

/**
 * Telemetry privacy Server Actions (M18-03).
 *
 * Only the workspace owner changes consent or deletes captured content; the
 * repository re-reads the actor's membership in its transaction. Captured text never
 * enters a form, a redirect, an audit entry or an error message.
 */

const OWNER_MESSAGE =
  "Seul le propriétaire de l'espace peut gérer le consentement et supprimer le contenu capturé.";

function isOwner(user: SessionUser): boolean {
  return user.workspace.role === "OWNER";
}

const workspaceConsentInput = z.object({ enabled: z.boolean() });

export async function setWorkspaceContentConsentAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireUser();
  if (!isOwner(user)) {
    return { status: "error", message: OWNER_MESSAGE };
  }

  const parsed = workspaceConsentInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let result;
  try {
    result = await setWorkspaceContentConsent({
      workspaceId: user.workspace.id,
      actorId: user.id,
      enabled: parsed.data.enabled,
    });
  } catch (error) {
    return unexpectedResult("setWorkspaceContentConsent", error);
  }

  if (result.status === "forbidden") {
    return { status: "error", message: OWNER_MESSAGE };
  }
  if (result.status === "invalid") {
    return rejectedResult("enabled", "Valeur invalide.");
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "content.consent_change",
    entityType: "CAPTURED_CONTENT",
    outcome: "SUCCESS",
    metadata: {
      scope: "WORKSPACE",
      enabled: parsed.data.enabled,
      deleted: result.deleted,
    },
  });

  revalidatePath("/privacy");
  return {
    status: "ok",
    message: parsed.data.enabled
      ? "Consentement de l'espace activé."
      : `Consentement désactivé : ${result.deleted} contenu(s) capturé(s) supprimé(s).`,
  };
}

const connectionConsentInput = z.object({
  kind: z.enum(CONNECTION_CONSENT_KINDS),
  connectionId: z.string().trim().min(1).max(128),
  enabled: z.boolean(),
});

export async function setConnectionContentConsentAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireUser();
  if (!isOwner(user)) {
    return { status: "error", message: OWNER_MESSAGE };
  }

  const parsed = connectionConsentInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let result;
  try {
    result = await setConnectionContentConsent({
      workspaceId: user.workspace.id,
      actorId: user.id,
      kind: parsed.data.kind,
      connectionId: parsed.data.connectionId,
      enabled: parsed.data.enabled,
    });
  } catch (error) {
    return unexpectedResult("setConnectionContentConsent", error);
  }

  if (result === "forbidden") {
    return { status: "error", message: OWNER_MESSAGE };
  }
  if (result === "not_found") {
    return rejectedResult("connectionId", "Connexion introuvable.");
  }
  if (result === "invalid") {
    return rejectedResult("kind", "Connexion invalide.");
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "content.consent_change",
    entityType: "CAPTURED_CONTENT",
    entityId: parsed.data.connectionId,
    outcome: "SUCCESS",
    metadata: {
      scope: parsed.data.kind,
      enabled: parsed.data.enabled,
    },
  });

  revalidatePath("/privacy");
  return {
    status: "ok",
    message: parsed.data.enabled
      ? "Consentement de la connexion activé."
      : "Consentement de la connexion retiré.",
  };
}

const deleteContentInput = z.object({ confirm: z.literal("yes") });

export async function deleteCapturedContentAction(values: unknown): Promise<ActionResult> {
  const user = await requireUser();
  if (!isOwner(user)) {
    return { status: "error", message: OWNER_MESSAGE };
  }

  const parsed = deleteContentInput.safeParse(values);
  if (!parsed.success) {
    return rejectedResult("confirm", "Confirmation requise.");
  }

  let result;
  try {
    result = await deleteWorkspaceCapturedContent({
      workspaceId: user.workspace.id,
      actorId: user.id,
    });
  } catch (error) {
    return unexpectedResult("deleteWorkspaceCapturedContent", error);
  }

  if (result.status === "forbidden") {
    return { status: "error", message: OWNER_MESSAGE };
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "content.delete",
    entityType: "CAPTURED_CONTENT",
    outcome: "SUCCESS",
    metadata: { deleted: result.deleted },
  });

  revalidatePath("/privacy");
  return {
    status: "ok",
    message: `Contenu capturé supprimé : ${result.deleted} entrée(s).`,
  };
}

const retentionPolicyInput = z.object({
  dataClass: z.enum(RETENTION_POLICY_KEYS),
  mode: z.enum(["default", "custom", "never"]),
  days: z.union([z.number(), z.string().trim().max(10)]).optional(),
});

/**
 * Sets one workspace retention window (M18-06): default, custom days or never.
 * Purges themselves stay operator-driven through `npm run db:cleanup`.
 */
export async function setRetentionPolicyAction(values: unknown): Promise<ActionResult> {
  const user = await requireUser();
  if (!isOwner(user)) {
    return { status: "error", message: OWNER_MESSAGE };
  }

  const parsed = retentionPolicyInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let retentionDays: number | null | undefined;
  if (parsed.data.mode === "default") {
    retentionDays = undefined;
  } else if (parsed.data.mode === "never") {
    retentionDays = null;
  } else {
    const days =
      typeof parsed.data.days === "number"
        ? parsed.data.days
        : parsed.data.days !== undefined && parsed.data.days !== ""
          ? Number(parsed.data.days)
          : Number.NaN;
    const error = retentionDaysError(parsed.data.dataClass, days);
    if (error) {
      return rejectedResult("days", error);
    }
    retentionDays = days;
  }

  let result;
  try {
    result = await setRetentionPolicy({
      workspaceId: user.workspace.id,
      actorId: user.id,
      dataClass: parsed.data.dataClass,
      retentionDays,
    });
  } catch (error) {
    return unexpectedResult("setRetentionPolicy", error);
  }

  if (result === "forbidden") {
    return { status: "error", message: OWNER_MESSAGE };
  }
  if (result === "invalid") {
    return rejectedResult("days", "Politique de rétention invalide.");
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "retention.policy_change",
    entityType: "RETENTION",
    outcome: "SUCCESS",
    metadata: {
      target: parsed.data.dataClass,
      mode: parsed.data.mode,
      days: parsed.data.mode === "custom" ? (retentionDays ?? 0) : 0,
    },
  });

  revalidatePath("/privacy");
  return { status: "ok", message: "Politique de rétention enregistrée." };
}
