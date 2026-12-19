import { describe, expect, it } from "vitest";
import {
  canChangeMemberRole,
  canGrantRole,
  canReadModule,
  canRemoveMember,
  effectivePermissions,
  hasPermission,
  PERMISSIONS,
  type Permission,
  type PermissionAccess,
} from "./permissions";
import type { WorkspaceRole } from "./workspace";

const ROLES: WorkspaceRole[] = ["OWNER", "ADMIN", "MEMBER", "VIEWER"];

/**
 * The whole preset, stated once. Changing a role means changing this table and the
 * implementation together, which is the point of pinning the matrix in a test.
 */
const EXPECTED: Record<WorkspaceRole, Permission[]> = {
  OWNER: [
    "read",
    "read-financial",
    "write-financial",
    "read-developer",
    "write-developer",
    "manage-credentials",
    "read-internal-rates",
    "access-personal-scope",
    "export",
    "manage-modules",
    "manage-members",
    "manage-categories",
    "manage-business",
  ],
  ADMIN: [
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
  ],
  MEMBER: [
    "read",
    "read-financial",
    "write-financial",
    "read-developer",
    "write-developer",
    "export",
  ],
  VIEWER: ["read", "read-financial", "read-developer"],
};

function as(role: WorkspaceRole, overrides: PermissionAccess["permissionOverrides"] = []): PermissionAccess {
  return { role, permissionOverrides: overrides };
}

describe("hasPermission", () => {
  it.each(ROLES.flatMap((role) => PERMISSIONS.map((permission) => [role, permission] as const)))(
    "answers the preset matrix for %s × %s",
    (role, permission) => {
      expect(hasPermission(as(role), permission)).toBe(EXPECTED[role].includes(permission));
    },
  );

  it("denies an unknown permission rather than defaulting to allowed", () => {
    expect(hasPermission(as("OWNER"), "delete-everything" as Permission)).toBe(false);
  });

  it("denies an unknown role rather than defaulting to allowed", () => {
    expect(hasPermission(as("SUPERUSER" as WorkspaceRole), "read")).toBe(false);
  });

  it("gives a viewer read access and nothing that changes the workspace", () => {
    expect(hasPermission(as("VIEWER"), "read")).toBe(true);
    expect(hasPermission(as("VIEWER"), "write-financial")).toBe(false);
    expect(hasPermission(as("VIEWER"), "write-developer")).toBe(false);
    expect(hasPermission(as("VIEWER"), "export")).toBe(false);
    expect(hasPermission(as("VIEWER"), "manage-modules")).toBe(false);
    expect(hasPermission(as("VIEWER"), "manage-members")).toBe(false);
  });
});

describe("permission overrides", () => {
  it("grants a permission beyond the role preset", () => {
    expect(hasPermission(as("VIEWER"), "export")).toBe(false);
    expect(hasPermission(as("VIEWER", [{ permission: "export", effect: "ALLOW" }]), "export")).toBe(
      true,
    );
  });

  it("removes a preset permission", () => {
    const access = as("MEMBER", [{ permission: "export", effect: "DENY" }]);

    expect(hasPermission(access, "export")).toBe(false);
    expect(hasPermission(access, "write-financial")).toBe(true);
  });

  it("makes an absent override inherit the preset", () => {
    const access = as("MEMBER", [{ permission: "read-internal-rates", effect: "ALLOW" }]);

    expect(hasPermission(access, "read-internal-rates")).toBe(true);
    expect(hasPermission(access, "export")).toBe(true);
  });

  it("ignores unknown permission and effect values", () => {
    const access = as("MEMBER", [
      { permission: "delete-everything", effect: "ALLOW" },
      { permission: "export", effect: "MAYBE" },
    ]);

    expect(hasPermission(access, "export")).toBe(true);
    expect(hasPermission(access, "delete-everything" as Permission)).toBe(false);
  });

  it("never elevates an unknown role", () => {
    const access = as("SUPERUSER" as WorkspaceRole, [{ permission: "read", effect: "ALLOW" }]);

    expect(hasPermission(access, "read")).toBe(false);
  });

  it("keeps the owner full regardless of stored overrides", () => {
    const access = as("OWNER", [{ permission: "read-internal-rates", effect: "DENY" }]);

    expect([...effectivePermissions(access)].sort()).toEqual([...PERMISSIONS].sort());
  });
});

describe("module read permissions", () => {
  it("separates financial and developer modules", () => {
    expect(canReadModule(as("VIEWER"), "budget")).toBe(true);
    expect(canReadModule(as("VIEWER"), "development")).toBe(true);

    const financialOnly = as("VIEWER", [{ permission: "read-developer", effect: "DENY" }]);
    expect(canReadModule(financialOnly, "budget")).toBe(true);
    expect(canReadModule(financialOnly, "development")).toBe(false);
    expect(canReadModule(financialOnly, "ai-costs")).toBe(false);
  });
});

describe("canRemoveMember", () => {
  it("never lets an admin remove the owner", () => {
    expect(canRemoveMember(as("ADMIN"), "OWNER")).toBe(false);
  });

  it("never lets anyone remove the owner through member management", () => {
    for (const role of ROLES) {
      expect(canRemoveMember(as(role), "OWNER")).toBe(false);
    }
  });

  it("lets the owner remove an admin, member or viewer", () => {
    expect(canRemoveMember(as("OWNER"), "ADMIN")).toBe(true);
    expect(canRemoveMember(as("OWNER"), "MEMBER")).toBe(true);
    expect(canRemoveMember(as("OWNER"), "VIEWER")).toBe(true);
  });

  it("lets an admin remove members and viewers, but not another admin", () => {
    expect(canRemoveMember(as("ADMIN"), "MEMBER")).toBe(true);
    expect(canRemoveMember(as("ADMIN"), "VIEWER")).toBe(true);
    expect(canRemoveMember(as("ADMIN"), "ADMIN")).toBe(false);
  });

  it("refuses members and viewers, who hold no member-management permission", () => {
    expect(canRemoveMember(as("MEMBER"), "VIEWER")).toBe(false);
    expect(canRemoveMember(as("VIEWER"), "MEMBER")).toBe(false);
  });

  it("honours a denied manage-members override", () => {
    const admin = as("ADMIN", [{ permission: "manage-members", effect: "DENY" }]);
    expect(canRemoveMember(admin, "MEMBER")).toBe(false);
    expect(canGrantRole(admin, "MEMBER")).toBe(false);
  });
});

describe("canGrantRole", () => {
  it("lets an owner grant every role except owner", () => {
    expect(canGrantRole(as("OWNER"), "ADMIN")).toBe(true);
    expect(canGrantRole(as("OWNER"), "MEMBER")).toBe(true);
    expect(canGrantRole(as("OWNER"), "VIEWER")).toBe(true);
    expect(canGrantRole(as("OWNER"), "OWNER")).toBe(false);
  });

  it("lets an admin grant members and viewers, never a peer admin", () => {
    expect(canGrantRole(as("ADMIN"), "MEMBER")).toBe(true);
    expect(canGrantRole(as("ADMIN"), "VIEWER")).toBe(true);
    expect(canGrantRole(as("ADMIN"), "ADMIN")).toBe(false);
    expect(canGrantRole(as("ADMIN"), "OWNER")).toBe(false);
  });

  it("refuses members, viewers and unknown roles", () => {
    for (const role of ["MEMBER", "VIEWER"] as const) {
      for (const granted of ROLES) {
        expect(canGrantRole(as(role), granted)).toBe(false);
      }
    }
    expect(canGrantRole(as("SUPERUSER" as WorkspaceRole), "VIEWER")).toBe(false);
  });
});

describe("canChangeMemberRole", () => {
  it("never lets an admin demote or promote the owner", () => {
    for (const nextRole of ROLES) {
      expect(canChangeMemberRole(as("ADMIN"), "OWNER", nextRole)).toBe(false);
    }
  });

  it("never lets anyone demote the owner, including the owner itself", () => {
    for (const actorRole of ROLES) {
      expect(canChangeMemberRole(as(actorRole), "OWNER", "MEMBER")).toBe(false);
    }
  });

  it("never grants the owner role through member management", () => {
    for (const actorRole of ROLES) {
      expect(canChangeMemberRole(as(actorRole), "MEMBER", "OWNER")).toBe(false);
    }
  });

  it("lets the owner move a member to admin, member or viewer", () => {
    expect(canChangeMemberRole(as("OWNER"), "MEMBER", "ADMIN")).toBe(true);
    expect(canChangeMemberRole(as("OWNER"), "ADMIN", "MEMBER")).toBe(true);
    expect(canChangeMemberRole(as("OWNER"), "MEMBER", "VIEWER")).toBe(true);
  });

  it("lets an admin move a member to viewer and back, but not to admin", () => {
    expect(canChangeMemberRole(as("ADMIN"), "MEMBER", "VIEWER")).toBe(true);
    expect(canChangeMemberRole(as("ADMIN"), "VIEWER", "MEMBER")).toBe(true);
    expect(canChangeMemberRole(as("ADMIN"), "MEMBER", "ADMIN")).toBe(false);
  });

  it("refuses an admin acting on another admin", () => {
    expect(canChangeMemberRole(as("ADMIN"), "ADMIN", "MEMBER")).toBe(false);
  });
});
