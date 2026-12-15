import { beforeEach, describe, expect, it, vi } from "vitest";

const requireUserMock = vi.fn();
const setWorkspaceContentConsentMock = vi.fn();
const setConnectionContentConsentMock = vi.fn();
const deleteWorkspaceCapturedContentMock = vi.fn();
const setRetentionPolicyMock = vi.fn();
const recordAuditEventSafelyMock = vi.fn();
const revalidatePathMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({ requireUser: () => requireUserMock() }));
vi.mock("@/modules/privacy/repository", () => ({
  setWorkspaceContentConsent: (...args: unknown[]) => setWorkspaceContentConsentMock(...args),
  setConnectionContentConsent: (...args: unknown[]) => setConnectionContentConsentMock(...args),
  deleteWorkspaceCapturedContent: (...args: unknown[]) =>
    deleteWorkspaceCapturedContentMock(...args),
}));
vi.mock("@/modules/retention/repository", () => ({
  setRetentionPolicy: (...args: unknown[]) => setRetentionPolicyMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const {
  deleteCapturedContentAction,
  setConnectionContentConsentAction,
  setRetentionPolicyAction,
  setWorkspaceContentConsentAction,
} = await import("./actions");

function sessionAs(role: string) {
  return {
    id: "user-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-1",
      name: "Personnel",
      kind: "PERSONAL",
      role,
      permissionOverrides: [],
      modules: ["development"],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  requireUserMock.mockReset().mockResolvedValue(sessionAs("OWNER"));
  setWorkspaceContentConsentMock.mockReset().mockResolvedValue({ status: "ok", deleted: 0 });
  setConnectionContentConsentMock.mockReset().mockResolvedValue("ok");
  deleteWorkspaceCapturedContentMock.mockReset().mockResolvedValue({ status: "ok", deleted: 3 });
  setRetentionPolicyMock.mockReset().mockResolvedValue("ok");
  recordAuditEventSafelyMock.mockReset();
  revalidatePathMock.mockReset();
});

describe("setWorkspaceContentConsentAction", () => {
  it("lets the owner enable consent and audits the state without content", async () => {
    const result = await setWorkspaceContentConsentAction({ enabled: true });

    expect(result.status).toBe("ok");
    expect(setWorkspaceContentConsentMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "user-1",
      enabled: true,
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        actorId: "user-1",
        action: "content.consent_change",
        entityType: "CAPTURED_CONTENT",
        outcome: "SUCCESS",
        metadata: { scope: "WORKSPACE", enabled: true, deleted: 0 },
      }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/privacy");
  });

  it("reports how many captured entries opt-out deleted", async () => {
    setWorkspaceContentConsentMock.mockResolvedValue({ status: "ok", deleted: 4 });

    const result = await setWorkspaceContentConsentAction({ enabled: false });

    expect(result.status).toBe("ok");
    expect(result.status === "ok" && result.message).toMatch(/4/);
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { scope: "WORKSPACE", enabled: false, deleted: 4 },
      }),
    );
  });

  it("refuses a non-owner before any repository call", async () => {
    requireUserMock.mockResolvedValue(sessionAs("ADMIN"));

    const result = await setWorkspaceContentConsentAction({ enabled: true });

    expect(result.status).toBe("error");
    expect(setWorkspaceContentConsentMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("rejects an invalid payload and a forbidden repository result without auditing", async () => {
    expect((await setWorkspaceContentConsentAction({ enabled: "yes" })).status).toBe("invalid");
    expect(setWorkspaceContentConsentMock).not.toHaveBeenCalled();

    setWorkspaceContentConsentMock.mockResolvedValue({ status: "forbidden" });
    expect((await setWorkspaceContentConsentAction({ enabled: true })).status).toBe("error");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});

describe("setConnectionContentConsentAction", () => {
  it("lets the owner toggle one connection and audits codes only", async () => {
    const result = await setConnectionContentConsentAction({
      kind: "INTEGRATION",
      connectionId: "connection-1",
      enabled: true,
    });

    expect(result.status).toBe("ok");
    expect(setConnectionContentConsentMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "user-1",
      kind: "INTEGRATION",
      connectionId: "connection-1",
      enabled: true,
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "content.consent_change",
        entityType: "CAPTURED_CONTENT",
        entityId: "connection-1",
        metadata: { scope: "INTEGRATION", enabled: true },
      }),
    );
  });

  it("reports a foreign or unknown connection safely", async () => {
    setConnectionContentConsentMock.mockResolvedValue("not_found");
    expect(
      (
        await setConnectionContentConsentAction({
          kind: "AI_CONNECTION",
          connectionId: "foreign",
          enabled: false,
        })
      ).status,
    ).toBe("invalid");

    expect(
      (
        await setConnectionContentConsentAction({
          kind: "BANK",
          connectionId: "connection-1",
          enabled: true,
        })
      ).status,
    ).toBe("invalid");
    expect(setConnectionContentConsentMock).toHaveBeenCalledTimes(1);
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses a non-owner before any repository call", async () => {
    requireUserMock.mockResolvedValue(sessionAs("MEMBER"));

    const result = await setConnectionContentConsentAction({
      kind: "AI_CONNECTION",
      connectionId: "connection-1",
      enabled: true,
    });

    expect(result.status).toBe("error");
    expect(setConnectionContentConsentMock).not.toHaveBeenCalled();
  });
});

describe("deleteCapturedContentAction", () => {
  it("deletes captured content for the owner and audits the count", async () => {
    const result = await deleteCapturedContentAction({ confirm: "yes" });

    expect(result.status).toBe("ok");
    expect(deleteWorkspaceCapturedContentMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "user-1",
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "content.delete",
        entityType: "CAPTURED_CONTENT",
        metadata: { deleted: 3 },
      }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/privacy");
  });

  it("requires explicit confirmation and refuses non-owners", async () => {
    expect((await deleteCapturedContentAction({})).status).toBe("invalid");
    expect(deleteWorkspaceCapturedContentMock).not.toHaveBeenCalled();

    requireUserMock.mockResolvedValue(sessionAs("ADMIN"));
    expect((await deleteCapturedContentAction({ confirm: "yes" })).status).toBe("error");
    expect(deleteWorkspaceCapturedContentMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});

describe("setRetentionPolicyAction", () => {
  it("sets a custom window for the owner and audits the class, mode and days", async () => {
    const result = await setRetentionPolicyAction({
      dataClass: "prompts",
      mode: "custom",
      days: "7",
    });

    expect(result.status).toBe("ok");
    expect(setRetentionPolicyMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "user-1",
      dataClass: "prompts",
      retentionDays: 7,
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "retention.policy_change",
        entityType: "RETENTION",
        metadata: { target: "prompts", mode: "custom", days: 7 },
      }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/privacy");
  });

  it("passes undefined for default and null for never", async () => {
    await setRetentionPolicyAction({ dataClass: "costs", mode: "default" });
    expect(setRetentionPolicyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ retentionDays: undefined }),
    );
    expect(recordAuditEventSafelyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ metadata: { target: "costs", mode: "default", days: 0 } }),
    );

    await setRetentionPolicyAction({ dataClass: "costs", mode: "never" });
    expect(setRetentionPolicyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ retentionDays: null }),
    );
    expect(recordAuditEventSafelyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ metadata: { target: "costs", mode: "never", days: 0 } }),
    );
  });

  it("enforces the audit minimum and integer days before any repository call", async () => {
    expect(
      (await setRetentionPolicyAction({ dataClass: "audit_events", mode: "custom", days: "100" })).status,
    ).toBe("invalid");
    expect(
      (await setRetentionPolicyAction({ dataClass: "prompts", mode: "custom", days: "abc" })).status,
    ).toBe("invalid");
    expect(
      (await setRetentionPolicyAction({ dataClass: "prompts", mode: "custom" })).status,
    ).toBe("invalid");
    expect(setRetentionPolicyMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses a non-owner, an unknown class and a forbidden repository result", async () => {
    expect(
      (await setRetentionPolicyAction({ dataClass: "unknown", mode: "never" })).status,
    ).toBe("invalid");

    requireUserMock.mockResolvedValue(sessionAs("ADMIN"));
    expect(
      (await setRetentionPolicyAction({ dataClass: "prompts", mode: "never" })).status,
    ).toBe("error");
    expect(setRetentionPolicyMock).not.toHaveBeenCalled();

    requireUserMock.mockResolvedValue(sessionAs("OWNER"));
    setRetentionPolicyMock.mockResolvedValue("forbidden");
    expect(
      (await setRetentionPolicyAction({ dataClass: "prompts", mode: "never" })).status,
    ).toBe("error");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});
