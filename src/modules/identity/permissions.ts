import type { ModuleKey } from "@/modules/catalog/catalog";
import type { WorkspaceRole } from "@/modules/identity/workspace";

/**
 * Permission matrix for a workspace membership (M7-05, refined by M18-01).
 *
 * Role presets are the default. A membership may carry additive `WorkspaceMemberPermission`
 * overrides: `ALLOW` grants an extra permission, `DENY` removes a preset one, and an
 * absent row inherits the preset. The owner always holds every permission and never
 * carries overrides.
 *
 * Deny-by-default: a permission absent from the effective set is refused, and an unknown
 * role, permission or override effect (values the database should never return) is
 * refused as well. Every guard, page, action and export consults this module; no caller
 * re-implements a role comparison.
 */

export const PERMISSIONS = [
  // Workspace shell: session, account, audit, alerts.
  "read",
  // Financial records: budget, real estate, loans, micro-business.
  "read-financial",
  "write-financial",
  // Developer telemetry: integrations, engineering, AI costs, agents.
  "read-developer",
  "write-developer",
  // Provider credentials: tokens, AI connections, bank connections.
  "manage-credentials",
  // Confidential internal cost rates (M10-03).
  "read-internal-rates",
  // Personal-workspace data, such as bank connections in a PERSONAL workspace.
  "access-personal-scope",
  "export",
  "manage-modules",
  "manage-members",
  "manage-categories",
  "manage-business",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_EFFECTS = ["ALLOW", "DENY"] as const;
export type PermissionEffect = (typeof PERMISSION_EFFECTS)[number];

/** One stored override, as read from `WorkspaceMemberPermission`. */
export type PermissionOverride = {
  permission: string;
  effect: string;
};

/** What a permission check needs from a membership: its role and its overrides. */
export type PermissionAccess = {
  role: WorkspaceRole;
  permissionOverrides?: readonly PermissionOverride[];
};

/** French labels for the members page and audit-facing explanations. */
export const PERMISSION_LABELS: Record<Permission, string> = {
  read: "Lire l'espace",
  "read-financial": "Lire les données financières",
  "write-financial": "Modifier les données financières",
  "read-developer": "Lire la télémétrie de développement",
  "write-developer": "Modifier la télémétrie de développement",
  "manage-credentials": "Gérer les identifiants fournisseurs",
  "read-internal-rates": "Lire les coûts internes",
  "access-personal-scope": "Accéder aux données personnelles (banque)",
  export: "Exporter les données",
  "manage-modules": "Gérer les modules",
  "manage-members": "Gérer les membres",
  "manage-categories": "Gérer les catégories",
  "manage-business": "Gérer les activités commerciales",
};

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

export function isPermissionEffect(value: unknown): value is PermissionEffect {
  return typeof value === "string" && (PERMISSION_EFFECTS as readonly string[]).includes(value);
}

const ROLE_PERMISSIONS: Readonly<Record<string, ReadonlySet<Permission>>> = {
  OWNER: new Set(PERMISSIONS),
  // An admin can manage the workspace without seeing confidential internal cost rates.
  ADMIN: new Set<Permission>([
    "read",
    "read-financial",
    "write-financial",
    "read-developer",
    "write-developer",
    "manage-credentials",
    "export",
    "manage-modules",
    "manage-members",
    "manage-categories",
    "manage-business",
  ]),
  MEMBER: new Set<Permission>([
    "read",
    "read-financial",
    "write-financial",
    "read-developer",
    "write-developer",
    "export",
  ]),
  // A viewer reads the workspace and nothing else: no write, no export, no settings.
  VIEWER: new Set<Permission>(["read", "read-financial", "read-developer"]),
};

/**
 * The permissions a membership actually holds: its preset, adjusted by its overrides.
 * The owner holds everything; an unknown role holds nothing and cannot be elevated by
 * an override; unknown permission or effect values are ignored.
 */
export function effectivePermissions(access: PermissionAccess): ReadonlySet<Permission> {
  const preset = ROLE_PERMISSIONS[access.role];
  if (!preset) {
    return new Set();
  }
  if (access.role === "OWNER") {
    return new Set(PERMISSIONS);
  }

  const effective = new Set(preset);
  for (const override of access.permissionOverrides ?? []) {
    if (!isPermission(override.permission)) {
      continue;
    }
    if (override.effect === "ALLOW") {
      effective.add(override.permission);
    } else if (override.effect === "DENY") {
      effective.delete(override.permission);
    }
  }

  return effective;
}

/** @returns whether `access` grants `permission`; `false` for anything unknown. */
export function hasPermission(access: PermissionAccess, permission: Permission): boolean {
  if (!isPermission(permission)) {
    return false;
  }

  return effectivePermissions(access).has(permission);
}

export function hasAnyPermission(
  access: PermissionAccess,
  permissions: readonly Permission[],
): boolean {
  return permissions.some((permission) => hasPermission(access, permission));
}

/** The read permission each module's data requires. */
export const MODULE_READ_PERMISSIONS: Record<ModuleKey, Permission> = {
  budget: "read-financial",
  "real-estate": "read-financial",
  "micro-business": "read-financial",
  development: "read-developer",
  "ai-costs": "read-developer",
  agents: "read-developer",
  profitability: "read-internal-rates",
  automation: "read",
  family: "read",
};

export function readPermissionForModule(key: ModuleKey): Permission {
  return MODULE_READ_PERMISSIONS[key] ?? "read";
}

export function canReadModule(access: PermissionAccess, key: ModuleKey): boolean {
  return hasPermission(access, readPermissionForModule(key));
}

/** Active modules the membership may read; the rest stay hidden on every screen. */
export function readableModules(
  access: PermissionAccess,
  modules: readonly ModuleKey[],
): ModuleKey[] {
  return modules.filter((key) => canReadModule(access, key));
}

/**
 * Categories are a workspace-wide vocabulary: renaming, merging, changing the kind of or
 * deleting one rewrites every member's budgets and transactions, private rows included.
 * Creating and using a category stays part of `write-financial`; changing the shared
 * vocabulary is its own permission (M8-02, M18-01).
 */
export function canManageCategories(access: PermissionAccess): boolean {
  return hasPermission(access, "manage-categories");
}

/**
 * Roles a given role may act on when managing memberships.
 *
 * `OWNER` is deliberately absent from every list: ownership is not demoted or removed
 * through the member-management path, by anyone. Transferring ownership is a separate,
 * explicit operation (M8-01), so an admin can never leave a workspace without an owner.
 */
const MANAGEABLE_ROLES: Readonly<Record<string, readonly WorkspaceRole[]>> = {
  OWNER: ["ADMIN", "MEMBER", "VIEWER"],
  ADMIN: ["MEMBER", "VIEWER"],
  MEMBER: [],
  VIEWER: [],
};

/**
 * Roles a given role may grant. Nobody grants `OWNER` here, and an admin cannot create
 * a peer admin: only the owner promotes to admin.
 */
const GRANTABLE_ROLES: Readonly<Record<string, readonly WorkspaceRole[]>> = {
  OWNER: ["ADMIN", "MEMBER", "VIEWER"],
  ADMIN: ["MEMBER", "VIEWER"],
  MEMBER: [],
  VIEWER: [],
};

function canManageMembership(actor: PermissionAccess, targetRole: WorkspaceRole): boolean {
  if (!hasPermission(actor, "manage-members")) {
    return false;
  }

  return MANAGEABLE_ROLES[actor.role]?.includes(targetRole) ?? false;
}

/**
 * @returns whether `actor` may grant `role`, through an invitation or a role
 * change. `OWNER` is in nobody's list: ownership is transferred explicitly.
 */
export function canGrantRole(actor: PermissionAccess, role: WorkspaceRole): boolean {
  if (!hasPermission(actor, "manage-members")) {
    return false;
  }

  return GRANTABLE_ROLES[actor.role]?.includes(role) ?? false;
}

/** @returns whether `actor` may remove the membership carrying `targetRole`. */
export function canRemoveMember(actor: PermissionAccess, targetRole: WorkspaceRole): boolean {
  return canManageMembership(actor, targetRole);
}

/**
 * @returns whether `actor` may move a member from `targetRole` to `nextRole`.
 * An admin can neither demote nor promote the owner, nor grant the owner role.
 */
export function canChangeMemberRole(
  actor: PermissionAccess,
  targetRole: WorkspaceRole,
  nextRole: WorkspaceRole,
): boolean {
  if (!canManageMembership(actor, targetRole)) {
    return false;
  }

  return canGrantRole(actor, nextRole);
}
