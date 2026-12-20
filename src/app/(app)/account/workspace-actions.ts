"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { invalidResult, unexpectedResult, type ActionResult } from "@/lib/actions";
import { requireUser } from "@/lib/auth/guard";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { hasPermission } from "@/modules/identity/permissions";
import { createWorkspace, listMemberships } from "@/modules/identity/repository";
import {
  ACTIVE_WORKSPACE_COOKIE,
  createWorkspaceSchema,
  type WorkspaceKind,
} from "@/modules/identity/workspace";

/**
 * Workspace creation and switching.
 *
 * The chosen workspace only ever travels as an identifier; `getSessionUser` re-checks
 * it against the user's memberships on every request. Creating a workspace makes the
 * signed-in user its OWNER and enables the baseline modules of its kind.
 */

async function activateWorkspaceCookie(workspaceId: string): Promise<void> {
  const store = await cookies();
  store.set(ACTIVE_WORKSPACE_COOKIE, workspaceId, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: process.env.NODE_ENV === "production",
    maxAge: 60 * 60 * 24 * 365,
  });
}

export async function createWorkspaceAction(values: unknown): Promise<ActionResult> {
  const user = await requireUser();

  const parsed = createWorkspaceSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let created: { id: string; name: string; kind: WorkspaceKind };
  try {
    created = await createWorkspace({
      userId: user.id,
      name: parsed.data.name,
      kind: parsed.data.kind,
    });
  } catch (error) {
    return unexpectedResult("createWorkspace", error);
  }

  await recordAuditEventSafely({
    workspaceId: created.id,
    actorId: user.id,
    action: "workspace.create",
    entityType: "WORKSPACE",
    entityId: created.id,
    outcome: "SUCCESS",
    metadata: { kind: created.kind },
  });

  await activateWorkspaceCookie(created.id);
  revalidatePath("/", "layout");
  return { status: "ok", message: `Espace « ${created.name} » créé et activé.` };
}

/**
 * Native form action: the selected workspace id must name one of the user's own
 * memberships. Anything else is ignored, cookie and database untouched.
 */
export async function switchWorkspaceAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const requested = formData.get("workspaceId");
  if (typeof requested !== "string" || requested.length === 0) {
    return;
  }

  const memberships = await listMemberships(user.id);
  const target = memberships.find((membership) => membership.id === requested);
  if (!target || !hasPermission(target.role, "read")) {
    return;
  }

  await activateWorkspaceCookie(target.id);
  revalidatePath("/", "layout");
  // Land somewhere every workspace has, instead of a page this workspace may not grant.
  redirect("/dashboard");
}
