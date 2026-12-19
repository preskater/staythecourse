import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireModule: vi.fn(),
  synchroniseConnection: vi.fn(),
  revalidateAiConnection: vi.fn(),
  synchroniseBankConnection: vi.fn(),
  redirect: vi.fn(),
  notFound: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => mocks.requireModule(...args),
}));
vi.mock("@/jobs/sync", () => ({
  synchroniseConnection: (...args: unknown[]) => mocks.synchroniseConnection(...args),
}));
vi.mock("@/modules/ai-costs/connections", () => ({
  revalidateAiConnection: (...args: unknown[]) => mocks.revalidateAiConnection(...args),
}));
vi.mock("@/modules/bank/sync", () => ({
  synchroniseBankConnection: (...args: unknown[]) => mocks.synchroniseBankConnection(...args),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    mocks.redirect(url);
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    mocks.notFound();
    throw new Error("not-found");
  },
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => mocks.revalidatePath(...args),
}));

const { retryConnectorAction } = await import("./actions");

function form(connectorType: string, connectionId = "conn-1") {
  const data = new FormData();
  data.set("connectorType", connectorType);
  data.set("connectionId", connectionId);
  return data;
}

function session(role = "OWNER", kind = "PERSONAL") {
  return {
    id: "user-1",
    workspace: { id: "ws-1", role, kind, name: "Espace", modules: ["development", "ai-costs", "budget"] },
  };
}

async function redirectedTo(data: FormData): Promise<string> {
  await expect(retryConnectorAction(data)).rejects.toThrow(/^redirect:/);
  return mocks.redirect.mock.calls.at(-1)![0] as string;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireModule.mockResolvedValue(session());
  mocks.synchroniseConnection.mockResolvedValue({ status: "SYNCHRONISED" });
  mocks.revalidateAiConnection.mockResolvedValue({ status: "valid" });
  mocks.synchroniseBankConnection.mockResolvedValue({
    status: "SYNCHRONISED",
    counters: {},
    lastSyncedAt: new Date(),
  });
});

describe("retryConnectorAction validation", () => {
  it("refuses a malformed request before any guard or flow runs", async () => {
    expect(await redirectedTo(form("UNKNOWN"))).toBe("/diagnostics/connectors?status=invalid");
    expect(await redirectedTo(form("INTEGRATION", "   "))).toBe(
      "/diagnostics/connectors?status=invalid",
    );
    expect(mocks.requireModule).not.toHaveBeenCalled();
    expect(mocks.synchroniseConnection).not.toHaveBeenCalled();
    expect(mocks.revalidateAiConnection).not.toHaveBeenCalled();
    expect(mocks.synchroniseBankConnection).not.toHaveBeenCalled();
  });
});

describe("integration retry", () => {
  it("reuses the bounded sync job with the actor and reports success", async () => {
    const url = await redirectedTo(form("INTEGRATION"));

    expect(mocks.requireModule).toHaveBeenCalledWith("development", "write");
    expect(mocks.synchroniseConnection).toHaveBeenCalledWith("ws-1", "conn-1", {
      actorId: "user-1",
    });
    expect(url).toBe("/diagnostics/connectors?status=retry-ok");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/diagnostics/connectors");
  });

  it("maps a failed run and a skipped run to safe statuses", async () => {
    mocks.synchroniseConnection.mockResolvedValue({ status: "FAILED", code: "UNAUTHORIZED" });
    expect(await redirectedTo(form("INTEGRATION"))).toBe(
      "/diagnostics/connectors?status=retry-failed",
    );

    mocks.synchroniseConnection.mockResolvedValue({ status: "SKIPPED", reason: "NO_TOKEN" });
    expect(await redirectedTo(form("INTEGRATION"))).toBe(
      "/diagnostics/connectors?status=retry-skipped&code=NO_TOKEN",
    );
  });

  it("refuses a viewer through the module guard before any flow runs", async () => {
    mocks.requireModule.mockRejectedValue(new Error("not-found"));

    await expect(retryConnectorAction(form("INTEGRATION"))).rejects.toThrow("not-found");
    expect(mocks.synchroniseConnection).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});

describe("AI provider retry", () => {
  it("revalidates the stored key with the actor and reports the outcome", async () => {
    expect(await redirectedTo(form("AI_PROVIDER", "ai-1"))).toBe(
      "/diagnostics/connectors?status=retry-ok",
    );
    expect(mocks.requireModule).toHaveBeenCalledWith("ai-costs", "write");
    expect(mocks.revalidateAiConnection).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "user-1",
      connectionId: "ai-1",
    });
  });

  it("refuses a member without the manager role and writes nothing", async () => {
    mocks.requireModule.mockResolvedValue(session("MEMBER"));

    expect(await redirectedTo(form("AI_PROVIDER", "ai-1"))).toBe(
      "/diagnostics/connectors?status=forbidden",
    );
    expect(mocks.revalidateAiConnection).not.toHaveBeenCalled();
  });

  it("maps invalid, unavailable, revoked and missing keys to safe statuses", async () => {
    mocks.revalidateAiConnection.mockResolvedValue({ status: "invalid", code: "UNAUTHORIZED" });
    expect(await redirectedTo(form("AI_PROVIDER"))).toBe(
      "/diagnostics/connectors?status=retry-failed",
    );

    mocks.revalidateAiConnection.mockResolvedValue({ status: "unavailable", code: "RATE_LIMITED" });
    expect(await redirectedTo(form("AI_PROVIDER"))).toBe(
      "/diagnostics/connectors?status=retry-failed",
    );

    mocks.revalidateAiConnection.mockResolvedValue({ status: "revoked" });
    expect(await redirectedTo(form("AI_PROVIDER"))).toBe(
      "/diagnostics/connectors?status=retry-skipped&code=REVOKED",
    );

    mocks.revalidateAiConnection.mockResolvedValue({ status: "not_found" });
    expect(await redirectedTo(form("AI_PROVIDER"))).toBe(
      "/diagnostics/connectors?status=retry-skipped&code=NOT_FOUND",
    );
  });
});

describe("bank retry", () => {
  it("runs a manual sync with the actor and respects the guards", async () => {
    expect(await redirectedTo(form("BANK", "bank-1"))).toBe(
      "/diagnostics/connectors?status=retry-ok",
    );
    expect(mocks.requireModule).toHaveBeenCalledWith("budget", "write");
    expect(mocks.synchroniseBankConnection).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      connectionId: "bank-1",
      dependencies: { trigger: "manual", actorId: "user-1" },
    });
  });

  it("refuses a non-owner in a personal workspace with notFound", async () => {
    mocks.requireModule.mockResolvedValue(session("ADMIN", "PERSONAL"));

    await expect(retryConnectorAction(form("BANK", "bank-1"))).rejects.toThrow("not-found");
    expect(mocks.notFound).toHaveBeenCalled();
    expect(mocks.synchroniseBankConnection).not.toHaveBeenCalled();
  });

  it("maps partial, failed and skipped results to allowlisted statuses", async () => {
    mocks.synchroniseBankConnection.mockResolvedValue({
      status: "PARTIAL",
      counters: {},
      code: "TRANSACTIONS_TRUNCATED",
    });
    expect(await redirectedTo(form("BANK"))).toBe(
      "/diagnostics/connectors?status=retry-failed",
    );

    mocks.synchroniseBankConnection.mockResolvedValue({
      status: "FAILED",
      counters: {},
      code: "UNAUTHORIZED",
    });
    expect(await redirectedTo(form("BANK"))).toBe(
      "/diagnostics/connectors?status=retry-failed",
    );

    mocks.synchroniseBankConnection.mockResolvedValue({ status: "SKIPPED", reason: "DAILY_LIMIT" });
    expect(await redirectedTo(form("BANK"))).toBe(
      "/diagnostics/connectors?status=retry-skipped&code=DAILY_LIMIT",
    );

    mocks.synchroniseBankConnection.mockResolvedValue({
      status: "SKIPPED",
      reason: "SOME_NEW_REASON" as never,
    });
    expect(await redirectedTo(form("BANK"))).toBe(
      "/diagnostics/connectors?status=retry-skipped&code=SKIPPED",
    );
  });

  it("never puts a connection id, an error text or a secret in the redirect URL", async () => {
    const url = await redirectedTo(form("INTEGRATION", "conn-secret-name"));

    expect(url).not.toContain("conn-secret-name");
    expect(url).not.toContain("UNAUTHORIZED");
    expect(url).not.toMatch(/sk-|ghp_|glpat-/);
  });
});
