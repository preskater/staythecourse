import { activeModules, isModuleKey, MODULE_KEYS, type ModuleKey } from "./catalog";

/**
 * Commercial entitlement hooks (M19-07).
 *
 * Technical module activation (`WorkspaceModule`) and commercial plans are separate
 * layers: a plan only restricts which active modules are effective and how many seats a
 * workspace may use. A plan change therefore never rewrites `WorkspaceModule`; it can
 * disable features without losing the owner's activation choices, and re-enabling the
 * plan restores them. No pricing or billing concept lives here.
 *
 * Pure and deterministic: same inputs, same output. Unknown plan keys fail closed (no
 * module, no new seat) rather than granting the default plan.
 */

export type PlanLimits = {
  label: string;
  /** `all` follows the module catalog; otherwise only these modules are entitled. */
  modules: "all" | readonly ModuleKey[];
  /** `null` means unlimited seats; a number caps active members + reserved seats. */
  seatLimit: number | null;
};

export const PLAN_KEYS = ["default", "restricted"] as const;
export type PlanKey = (typeof PLAN_KEYS)[number];

/** The plan used when a workspace has no entitlement row. */
export const DEFAULT_PLAN_KEY: PlanKey = "default";

export const PLAN_CATALOG: Readonly<Record<PlanKey, PlanLimits>> = {
  default: {
    label: "Complet",
    modules: "all",
    seatLimit: null,
  },
  // Non-priced placeholder used to exercise module and seat limits end to end.
  restricted: {
    label: "Restreint (exemple)",
    modules: ["budget", "real-estate", "development", "micro-business"],
    seatLimit: 2,
  },
};

export function isPlanKey(value: unknown): value is PlanKey {
  return typeof value === "string" && (PLAN_KEYS as readonly string[]).includes(value);
}

/** The plan definition for a stored key, or `null` for anything unknown. */
export function planFor(planKey: string | null | undefined): PlanLimits | null {
  return isPlanKey(planKey) ? PLAN_CATALOG[planKey] : null;
}

/** Human-readable plan label; an unknown stored key is named as such, never hidden. */
export function planLabel(planKey: string | null | undefined): string {
  return planFor(planKey)?.label ?? "Offre inconnue";
}

/** Modules the plan allows, in catalog order. Unknown plans allow none. */
export function planAllowedModules(planKey: string | null | undefined): readonly ModuleKey[] {
  const plan = planFor(planKey);
  if (!plan) return [];
  if (plan.modules === "all") return MODULE_KEYS;

  const allowed = new Set(plan.modules);
  return MODULE_KEYS.filter((key) => allowed.has(key));
}

export function planAllowsModule(
  planKey: string | null | undefined,
  moduleKey: ModuleKey,
): boolean {
  return planAllowedModules(planKey).includes(moduleKey);
}

/**
 * Effective modules for one workspace: technical activation AND plan entitlement.
 *
 * The technical rows are run through `activeModules` with `enabled` reduced by the
 * plan's allowlist, so prerequisites must themselves be both technically active and
 * entitled. Unknown plan keys yield no module.
 */
export function effectiveModulesForPlan(
  rows: readonly { moduleKey: string; enabled: boolean }[],
  plan: PlanLimits | null,
): ModuleKey[] {
  if (!plan) return [];

  const allowed = new Set(plan.modules === "all" ? MODULE_KEYS : plan.modules.filter(isModuleKey));
  return activeModules(
    rows.map((row) => ({
      moduleKey: row.moduleKey,
      enabled: row.enabled && allowed.has(row.moduleKey as ModuleKey),
    })),
  );
}

/** Effective modules from a stored plan key. Unknown keys fail closed. */
export function effectiveModules(
  rows: readonly { moduleKey: string; enabled: boolean }[],
  planKey: string | null | undefined,
): ModuleKey[] {
  return effectiveModulesForPlan(rows, planFor(planKey));
}

export type ModuleAvailability = "AVAILABLE" | "MODULE_DISABLED" | "NOT_ENTITLED";
export type ModuleSkipReason = Exclude<ModuleAvailability, "AVAILABLE">;

/**
 * Why a module can or cannot be used by a background job or import entry point.
 *
 * - `AVAILABLE`: technically active AND entitled (prerequisites included);
 * - `NOT_ENTITLED`: plan unknown or excludes the module or one of its prerequisites;
 * - `MODULE_DISABLED`: the plan allows it but technical activation does not.
 *
 * Plan exclusion is reported first so an operator does not try toggling activation
 * for a module the workspace's plan can never enable.
 */
export function moduleAvailability(
  rows: readonly { moduleKey: string; enabled: boolean }[],
  planKey: string | null | undefined,
  moduleKey: ModuleKey,
): ModuleAvailability {
  const plan = planFor(planKey);
  if (!plan) return "NOT_ENTITLED";
  if (effectiveModulesForPlan(rows, plan).includes(moduleKey)) return "AVAILABLE";
  if (!planAllowsModule(planKey, moduleKey)) return "NOT_ENTITLED";

  const technicallyActive = activeModules(rows);
  if (!technicallyActive.includes(moduleKey)) return "MODULE_DISABLED";

  return "NOT_ENTITLED";
}

export type SeatUsage = {
  /** `null` for unlimited; `0` for an unknown plan (fail closed). */
  limit: number | null;
  activeMembers: number;
  pendingInvitations: number;
  /** Seats already taken or reserved by a live invitation. */
  reserved: number;
  /** `null` when unlimited; never negative. */
  remaining: number | null;
};

/** Seat usage for a plan; used by invitation actions and the members page. */
export function seatUsage(
  planKey: string | null | undefined,
  input: { activeMembers: number; pendingInvitations: number },
): SeatUsage {
  const plan = planFor(planKey);
  const limit = plan ? plan.seatLimit : 0;
  const reserved = input.activeMembers + input.pendingInvitations;

  return {
    limit,
    activeMembers: input.activeMembers,
    pendingInvitations: input.pendingInvitations,
    reserved,
    remaining: limit === null ? null : Math.max(0, limit - reserved),
  };
}

/**
 * Whether a new invitation may be issued: active members plus live pending invitations
 * (excluding an invitation for the same address being replaced) must stay below the cap.
 */
export function canReserveSeat(
  planKey: string | null | undefined,
  input: { activeMembers: number; pendingInvitations: number },
): boolean {
  const plan = planFor(planKey);
  if (!plan) return false;
  if (plan.seatLimit === null) return true;

  return input.activeMembers + input.pendingInvitations < plan.seatLimit;
}

/**
 * Whether accepting an invitation may add a membership. An existing member consumes no
 * new seat (the invitation never escalates an existing membership).
 */
export function canAcceptSeat(
  planKey: string | null | undefined,
  input: { activeMembers: number; alreadyMember: boolean },
): boolean {
  if (input.alreadyMember) return true;

  const plan = planFor(planKey);
  if (!plan) return false;
  if (plan.seatLimit === null) return true;

  return input.activeMembers < plan.seatLimit;
}
