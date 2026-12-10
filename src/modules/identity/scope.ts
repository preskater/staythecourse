/**
 * Record scopes (M8-02): who may read and write one row inside a workspace.
 *
 * The matrix is the single source of truth consulted by every repository query:
 *
 * | Scope      | Read                  | Write                 |
 * |------------|-----------------------|-----------------------|
 * | PRIVATE    | creator only          | creator only          |
 * | SHARED     | every member          | every member          |
 * | READ_ONLY  | every member          | creator only          |
 *
 * Only the creator may move a row between scopes; otherwise a member could hide a
 * shared row from the rest of the household. Deny-by-default: an unknown scope reads
 * and writes as "not yours", never as shared.
 *
 * This module is pure (no database, no session): the client forms and the badges import
 * it as well as the repositories.
 */

export const RECORD_SCOPES = ["PRIVATE", "SHARED", "READ_ONLY"] as const;

export type RecordScope = (typeof RECORD_SCOPES)[number];

/** Who is asking. Both identifiers come from the session, never from the browser. */
export type Viewer = {
  workspaceId: string;
  userId: string;
};

/** The viewer a signed-in session resolves to; one shape for pages, actions and tests. */
export function viewerOf(user: {
  id: string;
  workspace: { id: string };
}): Viewer {
  return { workspaceId: user.workspace.id, userId: user.id };
}

/**
 * The `where` clause of a readable row.
 *
 * A creator's own rows are always readable; the other scopes are readable by every
 * member. `PRIVATE` is deliberately not written as `not: PRIVATE`: an unknown value
 * must fail closed.
 */
export function visibleTo(viewer: Viewer) {
  return {
    OR: [
      { scope: { in: ["SHARED" as const, "READ_ONLY" as const] } },
      { userId: viewer.userId },
    ],
  };
}

/**
 * The `where` clause of an editable row.
 *
 * A shared row is editable by every member granted the `write` permission by their role;
 * a private or read-only row only by its creator.
 */
export function writableBy(viewer: Viewer) {
  return {
    OR: [{ scope: "SHARED" as const }, { userId: viewer.userId }],
  };
}

/** `true` when `viewerId` may read a row carrying this scope and creator. */
export function canRead(
  row: { scope: RecordScope; userId: string | null },
  viewerId: string,
): boolean {
  return (
    row.userId === viewerId || row.scope === "SHARED" || row.scope === "READ_ONLY"
  );
}

/** `true` when `viewerId` may edit a row carrying this scope and creator. */
export function canWrite(
  row: { scope: RecordScope; userId: string | null },
  viewerId: string,
): boolean {
  return row.userId === viewerId || row.scope === "SHARED";
}

/** Only the creator changes a row's scope: sharing or hiding another person's row is not an edit. */
export function canChangeScope(
  row: { userId: string | null },
  viewerId: string,
): boolean {
  return row.userId === viewerId;
}

/**
 * The scope a row actually carries after an edit.
 *
 * The forms only offer the scope selector to the creator, but a Server Action is a
 * public endpoint: a forged payload can carry a scope the actor may not apply, and the
 * repository ignores it. The audit entry must say the same, or it would mislabel a
 * shared row's edit as private and hide it from the rest of the household.
 */
export function appliedRecordScope(
  row: { scope: RecordScope; canChangeScope: boolean },
  requested: RecordScope | undefined,
): RecordScope {
  return requested !== undefined && row.canChangeScope ? requested : row.scope;
}

export const RECORD_SCOPE_LABELS: Record<RecordScope, string> = {
  PRIVATE: "Privé",
  SHARED: "Partagé",
  READ_ONLY: "Lecture seule",
};

export const RECORD_SCOPE_HINTS: Record<RecordScope, string> = {
  PRIVATE: "Visible par vous seul.",
  SHARED: "Visible et modifiable par tous les membres du foyer.",
  READ_ONLY: "Visible par tous les membres ; vous seul pouvez la modifier.",
};
