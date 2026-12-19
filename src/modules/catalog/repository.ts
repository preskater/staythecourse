import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { activeModules, validateModuleChange, type ModuleChange, type ModuleKey } from "./catalog";
import {
  DEFAULT_PLAN_KEY,
  isPlanKey,
  moduleAvailability,
  planAllowedModules,
  planAllowsModule,
  planFor,
  planLabel,
  type ModuleAvailability,
  type PlanKey,
} from "./entitlements";

/**
 * Applies an enable/disable request to one workspace, after `validateModuleChange`.
 *
 * Only the `WorkspaceModule` row is written: enabling never creates records in the
 * module itself, and disabling keeps both its records and its configuration, so
 * re-enabling finds everything where it was. The caller has already resolved
 * `workspaceId` from the session's memberships; it is never taken from the browser.
 *
 * A commercial plan may exclude a module: enabling it is refused (`not_entitled`) and
 * the technical row is left untouched. Disabling stays possible, and a plan change
 * never rewrites these rows.
 */
export async function applyModuleChange(
  workspaceId: string,
  input: { key: unknown; enabled: boolean; config?: unknown },
): Promise<ModuleChange> {
  const prisma = getPrisma();
  const rows = await prisma.workspaceModule.findMany({
    where: { workspaceId },
    select: { moduleKey: true, enabled: true },
  });

  const change = validateModuleChange(input, activeModules(rows));
  if (change.status !== "ok") {
    return change;
  }

  if (change.enabled) {
    const entitlement = await prisma.workspaceEntitlement.findUnique({
      where: { workspaceId },
      select: { planKey: true },
    });
    const planKey = entitlement?.planKey ?? DEFAULT_PLAN_KEY;
    if (!planAllowsModule(planKey, change.key)) {
      return { status: "not_entitled", key: change.key };
    }
  }

  const config = change.config as Prisma.InputJsonObject | undefined;
  await prisma.workspaceModule.upsert({
    where: { workspaceId_moduleKey: { workspaceId, moduleKey: change.key } },
    create: { workspaceId, moduleKey: change.key, enabled: change.enabled, config },
    update: { enabled: change.enabled, config },
  });

  return change;
}

export type WorkspacePlanSummary = {
  /** Stored key; an unknown stored value is returned as-is and fails closed. */
  planKey: string;
  label: string;
  allowedModules: readonly ModuleKey[];
  /** `null` for unlimited; `0` for an unknown plan. */
  seatLimit: number | null;
  known: boolean;
};

/** Reads a workspace's plan; an absent row means the permissive default plan. */
export async function readWorkspacePlan(workspaceId: string): Promise<WorkspacePlanSummary> {
  const row = await getPrisma().workspaceEntitlement.findUnique({
    where: { workspaceId },
    select: { planKey: true },
  });
  const planKey = row?.planKey ?? DEFAULT_PLAN_KEY;
  const plan = planFor(planKey);

  return {
    planKey,
    label: planLabel(planKey),
    allowedModules: planAllowedModules(planKey),
    seatLimit: plan ? plan.seatLimit : 0,
    known: plan !== null,
  };
}

/**
 * Resolves whether a workspace may use one module right now.
 *
 * Used by background jobs and import entry points, which have no web session; web
 * pages and actions keep using the session's effective modules. Both layers apply the
 * same technical-activation AND entitlement rule.
 */
export async function readWorkspaceModuleAvailability(
  workspaceId: string,
  moduleKey: ModuleKey,
): Promise<ModuleAvailability> {
  const prisma = getPrisma();
  const [rows, entitlement] = await Promise.all([
    prisma.workspaceModule.findMany({
      where: { workspaceId },
      select: { moduleKey: true, enabled: true },
    }),
    prisma.workspaceEntitlement.findUnique({
      where: { workspaceId },
      select: { planKey: true },
    }),
  ]);

  return moduleAvailability(rows, entitlement?.planKey ?? DEFAULT_PLAN_KEY, moduleKey);
}

export type SetWorkspacePlanResult =
  | { status: "ok"; planKey: PlanKey }
  | { status: "unknown_plan" };

/**
 * Assigns a validated plan key to one workspace and audits the change.
 *
 * This is the entitlement hook future billing calls; there is no plan management UI.
 * Only `WorkspaceEntitlement` is written: technical module activation rows stay as
 * they are, so a later plan change restores the previous effective modules.
 */
export async function setWorkspacePlan(input: {
  workspaceId: string;
  planKey: unknown;
  actorId?: string | null;
}): Promise<SetWorkspacePlanResult> {
  if (!isPlanKey(input.planKey)) {
    return { status: "unknown_plan" };
  }

  await getPrisma().workspaceEntitlement.upsert({
    where: { workspaceId: input.workspaceId },
    create: { workspaceId: input.workspaceId, planKey: input.planKey },
    update: { planKey: input.planKey },
  });

  await recordAuditEventSafely({
    workspaceId: input.workspaceId,
    actorId: input.actorId ?? null,
    action: "workspace.plan_change",
    entityType: "WORKSPACE",
    entityId: input.workspaceId,
    outcome: "SUCCESS",
    metadata: { plan: input.planKey },
  });

  return { status: "ok", planKey: input.planKey };
}
