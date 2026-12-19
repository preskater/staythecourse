import { getPrisma } from "@/lib/db";
import type { ModuleKey } from "@/modules/catalog/catalog";
import { applyModuleChange, readWorkspacePlan } from "@/modules/catalog/repository";
import type { WorkspaceKind } from "@/modules/identity/workspace";
import {
  ONBOARDING_STEPS,
  moduleSelectionChanges,
  requiresPrivacyAcknowledgement,
  type ModuleActivationChange,
  type OnboardingState,
  type OnboardingStep,
  type OnboardingStepStatus,
  type ProjectMappingCounts,
  type SourceConnectionCounts,
} from "./domain";

/**
 * Workspace-scoped persistence of the onboarding wizard (M19-01).
 *
 * Every function takes the workspace identifier resolved from the session; the browser
 * never names a workspace. Nothing here calls a provider: source statuses are counts of
 * rows already stored in the database.
 */

export async function getOnboardingState(workspaceId: string): Promise<OnboardingState> {
  const row = await getPrisma().workspaceOnboarding.findUnique({
    where: { workspaceId },
    select: {
      privacyAcknowledgedAt: true,
      steps: { select: { step: true, status: true } },
    },
  });

  if (!row) {
    return { privacyAcknowledgedAt: null, steps: [] };
  }

  return {
    privacyAcknowledgedAt: row.privacyAcknowledgedAt,
    steps: row.steps.map((entry) => ({
      step: entry.step as OnboardingStep,
      status: entry.status as OnboardingStepStatus,
    })),
  };
}

/** Saves the workspace type and marks the type step done, in one transaction. */
export async function saveWorkspaceType(
  workspaceId: string,
  kind: WorkspaceKind,
  now = new Date(),
): Promise<void> {
  const prisma = getPrisma();

  await prisma.$transaction([
    prisma.workspace.update({ where: { id: workspaceId }, data: { kind } }),
    prisma.workspaceOnboarding.upsert({ where: { workspaceId }, create: { workspaceId }, update: {} }),
    prisma.onboardingStepRecord.upsert({
      where: { workspaceId_step: { workspaceId, step: "WORKSPACE_TYPE" } },
      create: { workspaceId, step: "WORKSPACE_TYPE", status: "DONE", decidedAt: now },
      update: { status: "DONE", decidedAt: now },
    }),
  ]);
}

/** Records the privacy acknowledgement and marks the privacy step done. */
export async function acknowledgePrivacy(workspaceId: string, now = new Date()): Promise<void> {
  const prisma = getPrisma();

  await prisma.$transaction([
    prisma.workspaceOnboarding.upsert({
      where: { workspaceId },
      create: { workspaceId, privacyAcknowledgedAt: now },
      // Re-acknowledging refreshes the instant; the acknowledgement is never withdrawn here.
      update: { privacyAcknowledgedAt: now },
    }),
    prisma.onboardingStepRecord.upsert({
      where: { workspaceId_step: { workspaceId, step: "PRIVACY" } },
      create: { workspaceId, step: "PRIVACY", status: "DONE", decidedAt: now },
      update: { status: "DONE", decidedAt: now },
    }),
  ]);
}

export type RecordStepResult = "ok" | "privacy_required";

/**
 * Marks one step done or skipped. Marking the source step done requires the privacy
 * acknowledgement; without it nothing is written. Skipping writes only the step record.
 */
export async function recordStep(
  workspaceId: string,
  step: OnboardingStep,
  status: OnboardingStepStatus,
  now = new Date(),
): Promise<RecordStepResult> {
  const prisma = getPrisma();

  if (requiresPrivacyAcknowledgement(step, status)) {
    const onboarding = await prisma.workspaceOnboarding.findUnique({
      where: { workspaceId },
      select: { privacyAcknowledgedAt: true },
    });
    if (!onboarding?.privacyAcknowledgedAt) {
      return "privacy_required";
    }
  }

  await prisma.$transaction([
    prisma.workspaceOnboarding.upsert({ where: { workspaceId }, create: { workspaceId }, update: {} }),
    prisma.onboardingStepRecord.upsert({
      where: { workspaceId_step: { workspaceId, step } },
      create: { workspaceId, step, status, decidedAt: now },
      update: { status, decidedAt: now },
    }),
  ]);

  return "ok";
}

/** Marks every undecided step skipped; decided steps keep their status. */
export async function skipRemainingSteps(workspaceId: string, now = new Date()): Promise<void> {
  const prisma = getPrisma();

  await prisma.$transaction([
    prisma.workspaceOnboarding.upsert({ where: { workspaceId }, create: { workspaceId }, update: {} }),
    prisma.onboardingStepRecord.createMany({
      data: ONBOARDING_STEPS.map((step) => ({
        workspaceId,
        step,
        status: "SKIPPED" as const,
        decidedAt: now,
      })),
      skipDuplicates: true,
    }),
  ]);
}

/**
 * Applies an already-validated module selection through the catalog rules and returns
 * the changes for the audit trail. Does not record the onboarding step itself.
 */
export async function applyModuleSelection(
  workspaceId: string,
  requested: readonly ModuleKey[],
): Promise<ModuleActivationChange[]> {
  const [stored, plan] = await Promise.all([
    getPrisma().workspaceModule.findMany({
      where: { workspaceId },
      select: { moduleKey: true, enabled: true },
    }),
    readWorkspacePlan(workspaceId),
  ]);
  // Plan-excluded rows are hidden from the wizard: saving the visible selection must
  // not rewrite their technical activation. A later plan change restores them intact.
  const entitledStored = stored.filter((row) =>
    plan.allowedModules.includes(row.moduleKey as ModuleKey),
  );
  const changes = moduleSelectionChanges(entitledStored, requested);

  for (const change of changes) {
    const result = await applyModuleChange(workspaceId, {
      key: change.key,
      enabled: change.enabled,
    });
    if (result.status !== "ok") {
      throw new Error(`module selection refused: ${result.status}`);
    }
  }

  return changes;
}

/**
 * Registered connection counts for the source step. Revoked AI keys and disconnected
 * bank connections are left out; nothing is fetched from a provider.
 */
export async function readSourceCounts(workspaceId: string): Promise<SourceConnectionCounts> {
  const prisma = getPrisma();
  const [development, aiCosts, budget] = await Promise.all([
    prisma.integrationConnection.count({
      where: { workspaceId, status: { not: "NOT_CONNECTED" } },
    }),
    prisma.aiProviderConnection.count({ where: { workspaceId, revokedAt: null } }),
    prisma.bankConnection.count({ where: { workspaceId, status: { not: "DISCONNECTED" } } }),
  ]);

  return { development, "ai-costs": aiCosts, budget };
}

/** Active projects and mapping rules already stored for the workspace. */
export async function readProjectMappingCounts(
  workspaceId: string,
): Promise<ProjectMappingCounts> {
  const prisma = getPrisma();
  const [projects, mappings] = await Promise.all([
    prisma.project.count({ where: { workspaceId, archivedAt: null } }),
    prisma.projectMapping.count({ where: { workspaceId } }),
  ]);

  return { projects, mappings };
}
