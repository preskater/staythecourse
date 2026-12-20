import { switchWorkspaceAction } from "@/app/(app)/account/workspace-actions";
import {
  type ActiveWorkspace,
  WORKSPACE_KIND_LABELS,
} from "@/modules/identity/workspace";

/**
 * Switches the active workspace through a cookie; `getSessionUser` re-checks that the
 * chosen id is one of the user's memberships on every request. Shown only when the user
 * belongs to more than one workspace (M7-01).
 */
export function WorkspaceSwitcher({
  memberships,
  currentId,
  className = "",
}: {
  memberships: readonly ActiveWorkspace[];
  currentId: string;
  className?: string;
}) {
  if (memberships.length < 2) {
    return null;
  }

  return (
    <form action={switchWorkspaceAction} className={`flex items-center gap-1 ${className}`}>
      <select
        key={currentId}
        name="workspaceId"
        defaultValue={currentId}
        aria-label="Espace de travail"
        className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
      >
        {memberships.map((membership) => (
          <option key={membership.id} value={membership.id}>
            {membership.name} — {WORKSPACE_KIND_LABELS[membership.kind]}
          </option>
        ))}
      </select>
      <button
        type="submit"
        className="rounded-md border border-zinc-300 px-2 py-1.5 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        Changer
      </button>
    </form>
  );
}
