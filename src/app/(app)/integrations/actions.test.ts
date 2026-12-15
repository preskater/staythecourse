import { beforeEach, describe, expect, it, vi } from "vitest";
import { passwordTag } from "@/lib/auth/password";
import type { WorkspaceRole } from "@/modules/identity/workspace";

const authMock = vi.fn();
const findActiveSessionMock = vi.fn();
const touchSessionMock = vi.fn();
const findOwnerByIdMock = vi.fn();
const listMembershipsMock = vi.fn();
const upsertConnectionMock = vi.fn();
const getIntegrationDeletionImpactMock = vi.fn();
const deleteIntegrationConnectionMock = vi.fn();
const synchroniseConnectionMock = vi.fn();
const redirectMock = vi.fn();
const revalidatePathMock = vi.fn();
const recordAuditEventSafelyMock = vi.fn();

vi.mock("@/auth", () => ({ auth: () => authMock() }));
vi.mock("@/modules/identity/sessions", () => ({
  findActiveSession: (...args: unknown[]) => findActiveSessionMock(...args),
  touchSession: (...args: unknown[]) => touchSessionMock(...args),
}));
vi.mock("@/modules/identity/repository", () => ({
  findOwnerById: (...args: unknown[]) => findOwnerByIdMock(...args),
  listMemberships: (...args: unknown[]) => listMembershipsMock(...args),
}));
vi.mock("@/modules/integrations/repository", () => ({
  upsertConnection: (...args: unknown[]) => upsertConnectionMock(...args),
  getIntegrationDeletionImpact: (...args: unknown[]) =>
    getIntegrationDeletionImpactMock(...args),
  deleteIntegrationConnection: (...args: unknown[]) =>
    deleteIntegrationConnectionMock(...args),
}));
vi.mock("@/jobs/sync", () => ({
  synchroniseConnection: (...args: unknown[]) => synchroniseConnectionMock(...args),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    redirectMock(url);
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));

const { connectProviderAction, deleteConnectionAction, syncConnectionAction } = await import(
  "./actions"
);

/**
 * Forged direct calls to a write Server Action, through the real guard.
 *
 * Server Actions are public endpoints: the browser's hidden button is not a control.
 * A viewer's POST must reach no repository function, while a member's goes through.
 */
const owner = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  passwordHash: "$2b$12$action-test-hash",
};

const sessionRecord = {
  id: "session-1",
  lastSeenAt: new Date(),
  user: owner,
};

const validToken = {
  user: { id: owner.id, email: owner.email, name: owner.name },
  passwordTag: passwordTag(owner.passwordHash),
  sessionId: sessionRecord.id,
};

function membership(role: WorkspaceRole) {
  return {
    id: "ws-1",
    name: "Espace",
    kind: "PERSONAL",
    role,
    modules: ["development"],
  };
}

function connectionForm(): FormData {
  const form = new FormData();
  form.set("provider", "GITHUB");
  form.set("instanceUrl", "");
  form.set("externalOwner", "preskater");
  form.set("token", "fictitious-read-only-token");
  return form;
}

beforeEach(() => {
  authMock.mockReset().mockResolvedValue(validToken);
  findActiveSessionMock.mockReset().mockResolvedValue(sessionRecord);
  touchSessionMock.mockReset().mockResolvedValue(undefined);
  findOwnerByIdMock.mockReset().mockResolvedValue(owner);
  listMembershipsMock.mockReset().mockResolvedValue([membership("OWNER")]);
  // The action uses the stored connection's identifier in the audit entry.
  upsertConnectionMock.mockReset().mockResolvedValue({ id: "connection-1" });
  getIntegrationDeletionImpactMock.mockReset();
  deleteIntegrationConnectionMock.mockReset().mockResolvedValue(true);
  synchroniseConnectionMock.mockReset().mockResolvedValue({ status: "SYNCHRONISED" });
  redirectMock.mockReset();
  revalidatePathMock.mockReset();
  recordAuditEventSafelyMock.mockReset();
});

describe("forged Server Action calls", () => {
  it("refuses a viewer's connect attempt with a 404 and writes nothing", async () => {
    listMembershipsMock.mockResolvedValue([membership("VIEWER")]);

    await expect(connectProviderAction(connectionForm())).rejects.toThrow("not-found");

    expect(upsertConnectionMock).not.toHaveBeenCalled();
    // A refusal writes nothing: the trail records what happened, not what was tried.
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it("refuses a viewer's manual synchronisation and starts no run", async () => {
    listMembershipsMock.mockResolvedValue([membership("VIEWER")]);
    const form = new FormData();
    form.set("connectionId", "connection-1");

    await expect(syncConnectionAction(form)).rejects.toThrow("not-found");

    expect(synchroniseConnectionMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it("refuses a member's connect attempt with a 404 and writes nothing", async () => {
    listMembershipsMock.mockResolvedValue([membership("MEMBER")]);

    await expect(connectProviderAction(connectionForm())).rejects.toThrow("not-found");

    expect(upsertConnectionMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it("lets an admin connect, scoped to their own workspace", async () => {
    listMembershipsMock.mockResolvedValue([membership("ADMIN")]);

    await expect(connectProviderAction(connectionForm())).rejects.toThrow(
      "redirect:/integrations?status=connected",
    );

    expect(upsertConnectionMock).toHaveBeenCalledTimes(1);
    expect(upsertConnectionMock.mock.calls[0][0]).toMatchObject({
      workspaceId: "ws-1",
      provider: "GITHUB",
    });

    expect(recordAuditEventSafelyMock).toHaveBeenCalledTimes(1);
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        actorId: owner.id,
        action: "integration.connect",
        entityId: "connection-1",
        outcome: "SUCCESS",
      }),
    );
  });
});

describe("deleteConnectionAction (M18-05)", () => {
  const impact = {
    connection: {
      id: "connection-1",
      provider: "GITHUB" as const,
      instanceUrl: "",
      externalOwner: "acme",
      hasStoredToken: true,
    },
    deleted: {
      projects: 2,
      issues: 1,
      milestones: 1,
      pullRequests: 3,
      releases: 0,
      deployments: 0,
      ciRuns: 1,
      ciJobs: 2,
      actionsBilling: 0,
      actionsUsage: 0,
      ciUsage: 0,
      ciMinuteRates: 0,
      timeEntries: 1,
      timeEntrySnapshots: 0,
      cacheEntries: 4,
      syncRuns: 5,
    },
    deletedTotal: 20,
    agentRunLinksRemoved: 2,
    kept: { costEntries: 10, agentRuns: 3 },
  };

  function deleteForm(values: Record<string, string>): FormData {
    const form = new FormData();
    for (const [key, value] of Object.entries(values)) form.set(key, value);
    return form;
  }

  it("refuses a viewer or a member before any repository call", async () => {
    for (const role of ["VIEWER", "MEMBER"] as WorkspaceRole[]) {
      listMembershipsMock.mockResolvedValue([membership(role)]);
      await expect(
        deleteConnectionAction(deleteForm({ connectionId: "connection-1", confirm: "yes" })),
      ).rejects.toThrow("not-found");
    }
    expect(getIntegrationDeletionImpactMock).not.toHaveBeenCalled();
    expect(deleteIntegrationConnectionMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("requires the explicit confirmation before computing impact or deleting", async () => {
    getIntegrationDeletionImpactMock.mockResolvedValue(impact);

    await expect(
      deleteConnectionAction(deleteForm({ connectionId: "connection-1" })),
    ).rejects.toThrow("redirect:/integrations/connection-1/delete?status=unconfirmed");

    expect(getIntegrationDeletionImpactMock).not.toHaveBeenCalled();
    expect(deleteIntegrationConnectionMock).not.toHaveBeenCalled();
  });

  it("reports a foreign or missing connection without deleting", async () => {
    getIntegrationDeletionImpactMock.mockResolvedValue(null);

    await expect(
      deleteConnectionAction(deleteForm({ connectionId: "foreign", confirm: "yes" })),
    ).rejects.toThrow("redirect:/integrations?status=not_found");
    expect(deleteIntegrationConnectionMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("deletes for an admin and audits counts only, never the token", async () => {
    listMembershipsMock.mockResolvedValue([membership("ADMIN")]);
    getIntegrationDeletionImpactMock.mockResolvedValue(impact);

    await expect(
      deleteConnectionAction(deleteForm({ connectionId: "connection-1", confirm: "yes" })),
    ).rejects.toThrow("redirect:/integrations?status=deleted");

    expect(deleteIntegrationConnectionMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      connectionId: "connection-1",
    });
    const [audit] = recordAuditEventSafelyMock.mock.calls[0] as [Record<string, unknown>];
    expect(audit).toMatchObject({
      workspaceId: "ws-1",
      actorId: owner.id,
      action: "integration.delete",
      entityType: "INTEGRATION",
      entityId: "connection-1",
      outcome: "SUCCESS",
      metadata: {
        provider: "GITHUB",
        with_auth: true,
        projects: 2,
        issues: 1,
        pull_requests: 3,
        sync_runs: 5,
        time_entries: 1,
        cache_entries: 4,
        agent_links: 2,
        deleted: 20,
      },
    });
    expect(JSON.stringify(audit)).not.toMatch(/fictitious-read-only-token|ciphertext/);
  });
});
