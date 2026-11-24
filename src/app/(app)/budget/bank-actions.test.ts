import { beforeEach, describe, expect, it, vi } from "vitest";

const requireModuleMock = vi.fn();
const startConnectionAuthorizationMock = vi.fn();
const startReauthorizationMock = vi.fn();
const disconnectBankConnectionMock = vi.fn();
const redirectMock = vi.fn();
const revalidatePathMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));

vi.mock("@/modules/bank/connection-service", () => ({
  startConnectionAuthorization: (...args: unknown[]) =>
    startConnectionAuthorizationMock(...args),
  startReauthorization: (...args: unknown[]) => startReauthorizationMock(...args),
  disconnectBankConnection: (...args: unknown[]) =>
    disconnectBankConnectionMock(...args),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    redirectMock(url);
    throw new Error(`redirect:${url}`);
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const {
  disconnectBankConnectionAction,
  reauthorizeBankConnectionAction,
  startBankConnectionAction,
} = await import("./bank-actions");

const user = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: {
    id: "ws-1",
    name: "Espace",
    kind: "PERSONAL",
    role: "OWNER",
    modules: ["budget"],
  },
};

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) {
    data.set(key, value);
  }
  return data;
}

beforeEach(() => {
  requireModuleMock.mockReset().mockResolvedValue(user);
  startConnectionAuthorizationMock
    .mockReset()
    .mockResolvedValue({ status: "ok", url: "https://webform-sandbox.finapi.test/wf/1" });
  startReauthorizationMock
    .mockReset()
    .mockResolvedValue({ status: "ok", url: "https://webform-sandbox.finapi.test/wf/2" });
  disconnectBankConnectionMock.mockReset().mockResolvedValue({ status: "ok" });
  redirectMock.mockReset();
  revalidatePathMock.mockReset();
});

describe("startBankConnectionAction", () => {
  it("checks the budget module, builds the flow for the session workspace, then leaves", async () => {
    await expect(
      startBankConnectionAction(form({ bankId: "280001" })),
    ).rejects.toThrow("redirect:https://webform-sandbox.finapi.test/wf/1");

    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write");
    expect(startConnectionAuthorizationMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      bankId: "280001",
    });
  });

  it("refuses a missing bank identifier before any provider call", async () => {
    await expect(startBankConnectionAction(form({}))).rejects.toThrow(
      "redirect:/budget?bank=invalid",
    );

    expect(startConnectionAuthorizationMock).not.toHaveBeenCalled();
  });

  it("reports a safe failure", async () => {
    startConnectionAuthorizationMock.mockResolvedValue({
      status: "error",
      message: "internal detail",
    });

    await expect(
      startBankConnectionAction(form({ bankId: "280001" })),
    ).rejects.toThrow("redirect:/budget?bank=error");
  });

  it("writes nothing when the guard refuses the session", async () => {
    requireModuleMock.mockRejectedValue(new Error("not-found"));

    await expect(
      startBankConnectionAction(form({ bankId: "280001" })),
    ).rejects.toThrow("not-found");

    expect(startConnectionAuthorizationMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });
});

describe("reauthorizeBankConnectionAction", () => {
  it("starts an update form for the scoped connection", async () => {
    await expect(
      reauthorizeBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:https://webform-sandbox.finapi.test/wf/2");

    expect(startReauthorizationMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      connectionId: "conn-1",
    });
  });

  it("refuses an empty connection identifier", async () => {
    await expect(
      reauthorizeBankConnectionAction(form({})),
    ).rejects.toThrow("redirect:/budget?bank=invalid");

    expect(startReauthorizationMock).not.toHaveBeenCalled();
  });
});

describe("disconnectBankConnectionAction", () => {
  it("revokes, refreshes the page data and confirms", async () => {
    await expect(
      disconnectBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget?bank=disconnected");

    expect(disconnectBankConnectionMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      connectionId: "conn-1",
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
  });

  it("reports a failed revocation without exposing why", async () => {
    disconnectBankConnectionMock.mockResolvedValue({
      status: "error",
      message: "provider detail",
    });

    await expect(
      disconnectBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget?bank=error");
  });
});
