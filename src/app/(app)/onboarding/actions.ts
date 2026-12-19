"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/guard";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { validateModuleSelection } from "@/modules/catalog/catalog";
import { readWorkspacePlan } from "@/modules/catalog/repository";
import { hasPermission } from "@/modules/identity/permissions";
import {
  completableStepSchema,
  onboardingStepSchema,
  workspaceKindSchema,
  type ModuleActivationChange,
} from "@/modules/onboarding/domain";
import {
  acknowledgePrivacy,
  applyModuleSelection,
  recordStep,
  saveWorkspaceType,
  skipRemainingSteps,
  type RecordStepResult,
} from "@/modules/onboarding/repository";

/**
 * Server Actions of the guided onboarding (M19-01).
 *
 * Every mutation requires the session and `manage-modules`; the workspace always comes
 * from the session. Steps only record progress or reuse existing rules (catalog
 * validation); no action here contacts a provider.
 */

const PAGE = "/onboarding";

function to(params: Record<string, string>): never {
  redirect(`${PAGE}?${new URLSearchParams(params).toString()}`);
}

function reportFailure(context: string, error: unknown): void {
  console.error(`[onboarding] ${context}: ${error instanceof Error ? error.name : typeof error}`);
}

async function writeOrError(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    reportFailure("write", error);
    return false;
  }
}

async function requireManager() {
  const user = await requireUser();
  if (!hasPermission(user.workspace.role, "manage-modules")) {
    to({ status: "forbidden" });
  }
  return user;
}

export async function saveWorkspaceTypeAction(formData: FormData): Promise<void> {
  const user = await requireManager();
  const kind = workspaceKindSchema.safeParse(formData.get("kind"));
  if (!kind.success) to({ step: "WORKSPACE_TYPE", status: "invalid" });

  if (!(await writeOrError(() => saveWorkspaceType(user.workspace.id, kind.data)))) {
    to({ status: "error" });
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "workspace.kind_change",
    entityType: "WORKSPACE",
    entityId: user.workspace.id,
    outcome: "SUCCESS",
    metadata: { kind: kind.data },
  });

  revalidatePath(PAGE);
  to({ status: "saved" });
}

export async function saveModulesAction(formData: FormData): Promise<void> {
  const user = await requireManager();
  const requested = formData.getAll("modules").map((value) => String(value));
  const selection = validateModuleSelection(requested);
  if (selection.status !== "ok") to({ step: "MODULES", status: "invalid" });

  const plan = await readWorkspacePlan(user.workspace.id);
  const notEntitled = selection.modules.some((key) => !plan.allowedModules.includes(key));
  if (notEntitled) to({ step: "MODULES", status: "not_entitled" });

  let changes: ModuleActivationChange[] = [];
  const saved = await writeOrError(async () => {
    changes = await applyModuleSelection(user.workspace.id, selection.modules);
    await recordStep(user.workspace.id, "MODULES", "DONE");
  });
  if (!saved) to({ status: "error" });

  for (const change of changes) {
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: change.enabled ? "module.enable" : "module.disable",
      entityType: "MODULE",
      entityId: change.key,
      outcome: "SUCCESS",
      metadata: { key: change.key, enabled: change.enabled },
    });
  }

  // Navigation and dashboard are rendered from the module activation: refresh every page.
  revalidatePath("/", "layout");
  to({ status: "saved" });
}

export async function acknowledgePrivacyAction(formData: FormData): Promise<void> {
  const user = await requireManager();
  if (formData.get("confirm") !== "yes") to({ step: "PRIVACY", status: "unconfirmed" });

  if (!(await writeOrError(() => acknowledgePrivacy(user.workspace.id)))) {
    to({ status: "error" });
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "onboarding.privacy_acknowledge",
    entityType: "WORKSPACE",
    entityId: user.workspace.id,
    outcome: "SUCCESS",
  });

  revalidatePath(PAGE);
  to({ status: "saved" });
}

/** Marks the source or project step done. The source step needs the privacy acknowledgement. */
export async function completeStepAction(formData: FormData): Promise<void> {
  const user = await requireManager();
  const step = completableStepSchema.safeParse(formData.get("step"));
  if (!step.success) to({ status: "invalid" });

  let result: RecordStepResult = "ok";
  try {
    result = await recordStep(user.workspace.id, step.data, "DONE");
  } catch (error) {
    reportFailure("completeStep", error);
    to({ status: "error" });
  }
  if (result === "privacy_required") to({ step: "PRIVACY", status: "privacy_required" });

  revalidatePath(PAGE);
  to({ status: "saved" });
}

export async function skipStepAction(formData: FormData): Promise<void> {
  const user = await requireManager();
  const step = onboardingStepSchema.safeParse(formData.get("step"));
  if (!step.success) to({ status: "invalid" });

  if (!(await writeOrError(() => recordStep(user.workspace.id, step.data, "SKIPPED")))) {
    to({ status: "error" });
  }

  revalidatePath(PAGE);
  to({ status: "skipped" });
}

/** Marks every undecided step skipped without touching any workspace data. */
export async function skipOnboardingAction(): Promise<void> {
  const user = await requireManager();
  if (!(await writeOrError(() => skipRemainingSteps(user.workspace.id)))) {
    to({ status: "error" });
  }

  revalidatePath(PAGE);
  to({ status: "skipped_all" });
}
