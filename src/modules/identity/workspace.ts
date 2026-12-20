/**
 * Workspaces: personal, family or company spaces a user reaches through a membership.
 *
 * Server-side only. The active workspace is resolved on every request from the
 * memberships stored in the database, never from a value the browser could choose
 * on its own.
 */

import { z } from "zod";
import type { ModuleKey } from "@/modules/catalog/catalog";

export type WorkspaceRole = "OWNER" | "ADMIN" | "MEMBER" | "VIEWER";
export type WorkspaceKind = "PERSONAL" | "FAMILY" | "COMPANY";

export const WORKSPACE_KIND_LABELS: Record<WorkspaceKind, string> = {
  PERSONAL: "Personnel",
  FAMILY: "Famille",
  COMPANY: "Entreprise",
};

/** Cookie naming the workspace a browser chose; validated against the user's memberships. */
export const ACTIVE_WORKSPACE_COOKIE = "dashboard-workspace";

/** Kinds a user may create from the account page; the personal one comes from the seed. */
export const CREATEABLE_WORKSPACE_KINDS = ["COMPANY", "FAMILY"] as const;
export type CreateableWorkspaceKind = (typeof CREATEABLE_WORKSPACE_KINDS)[number];

export const createWorkspaceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Le nom de l'espace est requis.")
    .max(80, "Le nom de l'espace est limité à 80 caractères."),
  kind: z.enum(CREATEABLE_WORKSPACE_KINDS, { message: "Type d'espace invalide." }),
});

export type CreateWorkspaceInput = z.input<typeof createWorkspaceSchema>;

const INITIAL_MODULES: Record<WorkspaceKind, readonly ModuleKey[]> = {
  PERSONAL: ["budget"],
  FAMILY: ["budget"],
  COMPANY: ["budget", "micro-business"],
};

/** Modules enabled on a freshly created workspace; the owner enables others on /modules. */
export function initialModulesForWorkspaceKind(kind: WorkspaceKind): readonly ModuleKey[] {
  return INITIAL_MODULES[kind];
}

/**
 * One of the session user's memberships, with the role it grants there and the
 * modules active in that workspace (see `activeModules`).
 */
export type ActiveWorkspace = {
  id: string;
  name: string;
  kind: WorkspaceKind;
  role: WorkspaceRole;
  modules: readonly ModuleKey[];
};

/** Identifier of the personal workspace every owner gets; matches the migration backfill. */
export function defaultWorkspaceId(userId: string): string {
  return `ws-${userId}`;
}

/**
 * Picks the workspace a request works in, among the user's own memberships (oldest
 * first).
 *
 * - No membership: `null`, and the caller refuses the session.
 * - A requested identifier the user is not a member of: `null` as well — a foreign
 *   workspace reads as "not found", never as "forbidden", so its existence leaks nothing.
 * - Nothing requested: the oldest membership, so the choice is stable across requests.
 */
export function resolveActiveWorkspace(
  memberships: readonly ActiveWorkspace[],
  requestedId?: string | null,
): ActiveWorkspace | null {
  if (requestedId) {
    return memberships.find((membership) => membership.id === requestedId) ?? null;
  }

  return memberships[0] ?? null;
}

/**
 * The workspace a request runs in when the browser holds a chosen identifier.
 *
 * A valid choice wins; a stale or foreign choice (membership removed since) falls back
 * to the oldest membership instead of turning a live session into a sign-out.
 */
export function resolveSessionWorkspace(
  memberships: readonly ActiveWorkspace[],
  requestedId?: string | null,
): ActiveWorkspace | null {
  return (
    resolveActiveWorkspace(memberships, requestedId) ?? resolveActiveWorkspace(memberships)
  );
}

/**
 * Commercial records (clients, projects) are readable by every member of the workspace,
 * but only its owner and admins write them: they carry billing terms and personal
 * contact details. M7-05 will replace this coarse split with its permission presets.
 */
export function canManageBusinessRecords(role: WorkspaceRole): boolean {
  return role === "OWNER" || role === "ADMIN";
}
