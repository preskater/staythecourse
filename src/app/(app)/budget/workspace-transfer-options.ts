import type { SessionUser } from "@/lib/auth/guard";
import { hasModule } from "@/modules/catalog/catalog";
import type { AccountSummary } from "@/modules/budget/domain";
import { listAccounts } from "@/modules/budget/repository";
import { hasPermission } from "@/modules/identity/permissions";
import { listMemberships } from "@/modules/identity/repository";
import type { ActiveWorkspace, WorkspaceKind } from "@/modules/identity/workspace";

/**
 * Who the signed-in user may exchange a typed transfer with from the active workspace.
 *
 * A company workspace pairs with the user's personal or family workspaces; a personal
 * or family workspace pairs with the user's company workspaces. Both sides need the
 * write permission and the budget module active (plus micro-business on the company
 * side), and each partner is listed with the accounts the user can see there.
 */
export type WorkspaceTransferWorkspaceOption = {
  id: string;
  name: string;
  kind: WorkspaceKind;
  accounts: AccountSummary[];
};

export type WorkspaceTransferOptions = {
  active: WorkspaceTransferWorkspaceOption;
  partners: WorkspaceTransferWorkspaceOption[];
};

function sideEligible(membership: ActiveWorkspace): boolean {
  if (!hasPermission(membership.role, "write") || !hasModule(membership, "budget")) {
    return false;
  }

  return membership.kind !== "COMPANY" || hasModule(membership, "micro-business");
}

export async function loadWorkspaceTransferOptions(
  user: SessionUser,
  activeAccounts: AccountSummary[],
): Promise<WorkspaceTransferOptions | null> {
  const memberships = await listMemberships(user.id);
  const active = memberships.find((membership) => membership.id === user.workspace.id);
  if (!active || !sideEligible(active)) {
    return null;
  }

  const partnerEligible = (membership: ActiveWorkspace): boolean => {
    if (membership.id === active.id || !sideEligible(membership)) {
      return false;
    }

    return active.kind === "COMPANY"
      ? membership.kind === "PERSONAL" || membership.kind === "FAMILY"
      : membership.kind === "COMPANY";
  };

  const partners: WorkspaceTransferWorkspaceOption[] = [];
  for (const membership of memberships) {
    if (!partnerEligible(membership)) {
      continue;
    }

    const accounts = await listAccounts({ workspaceId: membership.id, userId: user.id });
    if (accounts.length > 0) {
      partners.push({
        id: membership.id,
        name: membership.name,
        kind: membership.kind,
        accounts,
      });
    }
  }

  return {
    active: {
      id: active.id,
      name: active.name,
      kind: active.kind,
      accounts: activeAccounts,
    },
    partners,
  };
}
