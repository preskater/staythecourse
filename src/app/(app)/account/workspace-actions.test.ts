import { beforeEach, describe, expect, it, vi } from "vitest";

const requireUserMock = vi.fn();
const createWorkspaceMock = vi.fn();
const listMembershipsMock = vi.fn();
const auditMock = vi.fn();
const cookieSetMock = vi.fn();
const revalidatePathMock = vi.fn();
const redirectMock = vi.fn((url: string) => {
  throw new Error(`redirect:${url}`);
});

vi.mock("@/lib/auth/guard", () => ({ requireUser: () => requireUserMock() }));
vi.mock("@/modules/identity/repository", () => ({
  createWorkspace: (...args: unknown[]) => createWorkspaceMock(...args),
  listMemberships: (...args: unknown[]) => listMembershipsMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: (...args: unknown[]) => cookieSetMock(...args) }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => redirectMock(url),
}));

const { createWorkspaceAction, switchWorkspaceAction } = await import(
  "./workspace-actions"
);

const OWNER = {
  id: "owner-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: {
    id: "ws-owner-1",
    name: "Personnel",
    kind: "PERSONAL",
    role: "OWNER",
    modules: ["budget"],
  },
};

const COMPANY = {
  id: "ws-company",
  name: "Entreprise",
  kind: "COMPANY",
  role: "OWNER",
  modules: ["budget", "micro-business"],
};

beforeEach(() => {
  requireUserMock.mockReset().mockResolvedValue(OWNER);
  createWorkspaceMock.mockReset();
  listMembershipsMock.mockReset().mockResolvedValue([OWNER.workspace, COMPANY]);
  auditMock.mockReset();
  cookieSetMock.mockReset();
  revalidatePathMock.mockReset();
  redirectMock.mockClear();
});

describe("createWorkspaceAction", () => {
  it("creates the workspace for the signed-in user, audits it and activates it", async () => {
    createWorkspaceMock.mockResolvedValue({
      id: "ws-company",
      name: "Entreprise",
      kind: "COMPANY",
      modules: ["budget", "micro-business"],
    });

    const result = await createWorkspaceAction({ name: " Entreprise ", kind: "COMPANY" });

    expect(result.status).toBe("ok");
    expect(createWorkspaceMock).toHaveBeenCalledWith({
      userId: OWNER.id,
      name: "Entreprise",
      kind: "COMPANY",
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-company",
        actorId: OWNER.id,
        action: "workspace.create",
        entityType: "WORKSPACE",
        entityId: "ws-company",
        metadata: { kind: "COMPANY" },
      }),
    );
    expect(cookieSetMock).toHaveBeenCalledWith(
      "dashboard-workspace",
      "ws-company",
      expect.objectContaining({ httpOnly: true, sameSite: "lax", path: "/" }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/", "layout");
  });

  it("refuses an empty name or an unknown kind before writing", async () => {
    expect((await createWorkspaceAction({ name: "   ", kind: "COMPANY" })).status).toBe(
      "invalid",
    );
    expect((await createWorkspaceAction({ name: "Entreprise", kind: "PERSONAL" })).status).toBe(
      "invalid",
    );
    expect(createWorkspaceMock).not.toHaveBeenCalled();
    expect(cookieSetMock).not.toHaveBeenCalled();
  });

  it("reports a database failure without switching workspace", async () => {
    createWorkspaceMock.mockRejectedValue(new Error("connection lost"));

    const result = await createWorkspaceAction({ name: "Entreprise", kind: "COMPANY" });

    expect(result.status).toBe("error");
    expect(auditMock).not.toHaveBeenCalled();
    expect(cookieSetMock).not.toHaveBeenCalled();
  });

  it("checks the session first", async () => {
    requireUserMock.mockRejectedValue(new Error("redirect:/login"));

    await expect(
      createWorkspaceAction({ name: "Entreprise", kind: "COMPANY" }),
    ).rejects.toThrow("redirect:/login");
    expect(createWorkspaceMock).not.toHaveBeenCalled();
  });
});

describe("switchWorkspaceAction", () => {
  it("sets the cookie when the workspace is one of the user's memberships, then lands on the dashboard", async () => {
    const form = new FormData();
    form.set("workspaceId", COMPANY.id);

    await expect(switchWorkspaceAction(form)).rejects.toThrow("redirect:/dashboard");

    expect(cookieSetMock).toHaveBeenCalledWith(
      "dashboard-workspace",
      COMPANY.id,
      expect.objectContaining({ httpOnly: true, sameSite: "lax", path: "/" }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/", "layout");
    expect(redirectMock).toHaveBeenCalledWith("/dashboard");
  });

  it("ignores a foreign, unknown or empty workspace id", async () => {
    const foreign = new FormData();
    foreign.set("workspaceId", "ws-someone-else");
    await switchWorkspaceAction(foreign);

    const missing = new FormData();
    await switchWorkspaceAction(missing);

    expect(cookieSetMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });
});
