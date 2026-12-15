import { beforeEach, describe, expect, it, vi } from "vitest";

const requireModuleMock = vi.fn();
const startConnectionAuthorizationMock = vi.fn();
const startReauthorizationMock = vi.fn();
const disconnectBankConnectionMock = vi.fn();
const searchBanksMock = vi.fn();
const mapBankAccountMock = vi.fn();
const unmapBankAccountMock = vi.fn();
const synchroniseBankConnectionMock = vi.fn();
const getBankDeletionImpactMock = vi.fn();
const deleteBankConnectionRecordMock = vi.fn();
const recordAuditEventSafelyMock = vi.fn();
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
  searchBanks: (...args: unknown[]) => searchBanksMock(...args),
  mapBankAccount: (...args: unknown[]) => mapBankAccountMock(...args),
  unmapBankAccount: (...args: unknown[]) => unmapBankAccountMock(...args),
}));

vi.mock("@/modules/bank/sync", () => ({
  synchroniseBankConnection: (...args: unknown[]) =>
    synchroniseBankConnectionMock(...args),
}));
vi.mock("@/modules/bank/repository", () => ({
  getBankDeletionImpact: (...args: unknown[]) => getBankDeletionImpactMock(...args),
  deleteBankConnectionRecord: (...args: unknown[]) =>
    deleteBankConnectionRecordMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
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

const {
  deleteBankConnectionAction,
  disconnectBankConnectionAction,
  mapBankAccountAction,
  reauthorizeBankConnectionAction,
  searchBanksAction,
  startBankConnectionAction,
  syncBankConnectionAction,
  unmapBankAccountAction,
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
  searchBanksMock
    .mockReset()
    .mockResolvedValue({ status: "ok", banks: [{ externalId: "280001", name: "Banque Fictive" }] });
  mapBankAccountMock.mockReset().mockResolvedValue({ status: "ok" });
  unmapBankAccountMock.mockReset().mockResolvedValue({ status: "ok" });
  synchroniseBankConnectionMock.mockReset().mockResolvedValue({
    status: "SYNCHRONISED",
    counters: {},
    lastSyncedAt: new Date(),
  });
  redirectMock.mockReset();
  revalidatePathMock.mockReset();
  getBankDeletionImpactMock.mockReset();
  deleteBankConnectionRecordMock.mockReset().mockResolvedValue(true);
  recordAuditEventSafelyMock.mockReset().mockResolvedValue(undefined);
});

describe("startBankConnectionAction", () => {
  it("checks the budget module, builds the flow for the session workspace, then leaves", async () => {
    await expect(
      startBankConnectionAction(form({ bankId: "280001" })),
    ).rejects.toThrow("redirect:https://webform-sandbox.finapi.test/wf/1");

    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write-financial");
    expect(startConnectionAuthorizationMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      bankId: "280001",
    });
  });

  it("refuses connecting without the manage-credentials permission", async () => {
    requireModuleMock.mockResolvedValue({
      ...user,
      workspace: { ...user.workspace, kind: "FAMILY", role: "MEMBER" },
    });

    await expect(
      startBankConnectionAction(form({ bankId: "280001" })),
    ).rejects.toThrow("not-found");

    expect(startConnectionAuthorizationMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it("refuses a missing bank identifier before any provider call", async () => {
    await expect(startBankConnectionAction(form({}))).rejects.toThrow(
      "redirect:/budget/bank?bank=invalid",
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
    ).rejects.toThrow("redirect:/budget/bank?bank=error");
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
    ).rejects.toThrow("redirect:/budget/bank?bank=invalid");

    expect(startReauthorizationMock).not.toHaveBeenCalled();
  });
});

describe("disconnectBankConnectionAction", () => {
  it("revokes, refreshes the page data and confirms", async () => {
    await expect(
      disconnectBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=disconnected");

    expect(disconnectBankConnectionMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      connectionId: "conn-1",
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget/bank");
  });

  it("reports a failed revocation without exposing why", async () => {
    disconnectBankConnectionMock.mockResolvedValue({
      status: "error",
      message: "provider detail",
    });

    await expect(
      disconnectBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=error");
  });
});

describe("searchBanksAction", () => {
  it("requires the budget read permission and returns safe bank options", async () => {
    const result = await searchBanksAction("Banque");

    expect(requireModuleMock).toHaveBeenCalledWith("budget", "read-financial");
    expect(searchBanksMock).toHaveBeenCalledWith("Banque");
    expect(result).toEqual({
      status: "ok",
      banks: [{ externalId: "280001", name: "Banque Fictive" }],
    });
  });

  it("refuses a too-short query before calling finAPI", async () => {
    const result = await searchBanksAction("a");

    expect(result.status).toBe("error");
    expect(searchBanksMock).not.toHaveBeenCalled();
  });

  it("writes nothing when the guard refuses the session", async () => {
    requireModuleMock.mockRejectedValue(new Error("not-found"));

    await expect(searchBanksAction("Banque")).rejects.toThrow("not-found");
    expect(searchBanksMock).not.toHaveBeenCalled();
  });
});

describe("mapBankAccountAction", () => {
  it("validates and scopes the mapping to the session workspace", async () => {
    const values = {
      mode: "existing" as const,
      connectionId: "conn-1",
      externalAccountId: "ext-1",
      accountId: "acc-1",
    };

    const result = await mapBankAccountAction(values);

    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write-financial");
    expect(mapBankAccountMock).toHaveBeenCalledWith({
      ...values,
      workspaceId: "ws-1",
      userId: "user-1",
    });
    expect(result).toEqual({ status: "ok" });
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget/bank");
  });

  it("returns field errors for an invalid body without calling the service", async () => {
    const result = await mapBankAccountAction({
      mode: "existing",
      connectionId: "conn-1",
    });

    expect(result.status).toBe("invalid");
    expect(mapBankAccountMock).not.toHaveBeenCalled();
  });

  it("does not refresh when the mapping is refused", async () => {
    mapBankAccountMock.mockResolvedValue({
      status: "invalid",
      message: "Devise différente.",
      fieldErrors: { accountId: ["Devise différente."] },
    });

    await mapBankAccountAction({
      mode: "existing",
      connectionId: "conn-1",
      externalAccountId: "ext-1",
      accountId: "acc-1",
    });

    expect(revalidatePathMock).not.toHaveBeenCalled();
  });
});

describe("unmapBankAccountAction", () => {
  it("unmaps for the session workspace", async () => {
    const result = await unmapBankAccountAction("link-1");

    expect(unmapBankAccountMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      linkId: "link-1",
    });
    expect(result).toEqual({ status: "ok" });
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget/bank");
  });

  it("refuses an empty link id", async () => {
    const result = await unmapBankAccountAction("");

    expect(result.status).toBe("invalid");
    expect(unmapBankAccountMock).not.toHaveBeenCalled();
  });
});

describe("syncBankConnectionAction", () => {
  it("runs a manual refresh and reports success", async () => {
    await expect(
      syncBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=sync_ok");

    expect(synchroniseBankConnectionMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      connectionId: "conn-1",
      dependencies: { trigger: "manual", actorId: "user-1" },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget/bank");
  });

  it("distinguishes partial and failed outcomes", async () => {
    synchroniseBankConnectionMock.mockResolvedValueOnce({
      status: "PARTIAL",
      code: "NETWORK",
      counters: {},
    });
    await expect(
      syncBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=sync_partial");

    synchroniseBankConnectionMock.mockResolvedValueOnce({
      status: "FAILED",
      code: "UNAUTHORIZED",
      counters: {},
    });
    await expect(
      syncBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=sync_error");
  });

  it("maps the cooldown and daily limit skips", async () => {
    synchroniseBankConnectionMock.mockResolvedValueOnce({
      status: "SKIPPED",
      reason: "REFRESH_COOLDOWN",
    });
    await expect(
      syncBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=sync_refresh_cooldown");

    synchroniseBankConnectionMock.mockResolvedValueOnce({
      status: "SKIPPED",
      reason: "DAILY_LIMIT",
    });
    await expect(
      syncBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=sync_daily_limit");
  });

  it("refuses an empty connection identifier", async () => {
    await expect(syncBankConnectionAction(form({}))).rejects.toThrow(
      "redirect:/budget/bank?bank=sync_invalid",
    );
    expect(synchroniseBankConnectionMock).not.toHaveBeenCalled();
  });

  it("writes nothing when the guard refuses the session", async () => {
    requireModuleMock.mockRejectedValue(new Error("not-found"));

    await expect(
      syncBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("not-found");
    expect(synchroniseBankConnectionMock).not.toHaveBeenCalled();
  });
});

describe("bank action authorisation", () => {
  it("refuses a personal workspace where the member is not the owner", async () => {
    requireModuleMock.mockResolvedValue({
      ...user,
      workspace: { ...user.workspace, role: "ADMIN" },
    });

    await expect(
      startBankConnectionAction(form({ bankId: "280001" })),
    ).rejects.toThrow("not-found");
    expect(startConnectionAuthorizationMock).not.toHaveBeenCalled();
  });

  it("sends an anonymous session to the sign-in page without writing", async () => {
    requireModuleMock.mockRejectedValue(new Error("redirect:/login"));

    await expect(
      syncBankConnectionAction(form({ connectionId: "conn-1" })),
    ).rejects.toThrow("redirect:/login");
    expect(synchroniseBankConnectionMock).not.toHaveBeenCalled();
  });

  it("refuses a mapping when the budget module is unavailable", async () => {
    requireModuleMock.mockRejectedValue(new Error("not-found"));

    await expect(
      mapBankAccountAction({
        mode: "existing",
        connectionId: "conn-1",
        externalAccountId: "9001",
        accountId: "acc-1",
      }),
    ).rejects.toThrow("not-found");
    expect(mapBankAccountMock).not.toHaveBeenCalled();
  });
});

describe("deleteBankConnectionAction (M18-05)", () => {
  const connectedImpact = {
    connection: {
      id: "bank-1",
      bankName: "Banque Fictive",
      status: "CONNECTED" as const,
      hasIdentity: true,
      lastSyncedAt: new Date("2026-12-15T08:00:00Z"),
    },
    deleted: { connection: 1, accountLinks: 2, authorizationStates: 1, identity: 1 },
    kept: { linkedAccounts: 2, importedTransactions: 5 },
    willRevokeAtProvider: true,
  };

  it("refuses a member without manage-credentials or outside the personal scope", async () => {
    requireModuleMock.mockResolvedValue({
      ...user,
      workspace: { ...user.workspace, kind: "FAMILY", role: "MEMBER" },
    });

    await expect(
      deleteBankConnectionAction(form({ connectionId: "bank-1", confirm: "yes" })),
    ).rejects.toThrow("not-found");
    expect(getBankDeletionImpactMock).not.toHaveBeenCalled();
    expect(deleteBankConnectionRecordMock).not.toHaveBeenCalled();
  });

  it("requires confirmation and redirects to the preview page", async () => {
    await expect(
      deleteBankConnectionAction(form({ connectionId: "bank-1" })),
    ).rejects.toThrow("redirect:/budget/bank/bank-1/delete?status=unconfirmed");
    expect(getBankDeletionImpactMock).not.toHaveBeenCalled();
    expect(disconnectBankConnectionMock).not.toHaveBeenCalled();
    expect(deleteBankConnectionRecordMock).not.toHaveBeenCalled();
  });

  it("reports a foreign connection without revoking or deleting", async () => {
    getBankDeletionImpactMock.mockResolvedValue(null);

    await expect(
      deleteBankConnectionAction(form({ connectionId: "foreign", confirm: "yes" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=not_found");
    expect(disconnectBankConnectionMock).not.toHaveBeenCalled();
    expect(deleteBankConnectionRecordMock).not.toHaveBeenCalled();
  });

  it("revokes at finAPI, deletes the row and audits counts only", async () => {
    getBankDeletionImpactMock.mockResolvedValue(connectedImpact);
    disconnectBankConnectionMock.mockResolvedValue({ status: "ok" });

    await expect(
      deleteBankConnectionAction(form({ connectionId: "bank-1", confirm: "yes" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=deleted");

    expect(disconnectBankConnectionMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-1",
      connectionId: "bank-1",
    });
    expect(deleteBankConnectionRecordMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      connectionId: "bank-1",
    });
    const [audit] = recordAuditEventSafelyMock.mock.calls[0] as [Record<string, unknown>];
    expect(audit).toMatchObject({
      action: "bank.delete",
      entityType: "BANK_CONNECTION",
      entityId: "bank-1",
      metadata: {
        bank_status: "CONNECTED",
        account_links: 2,
        authorization_states: 1,
        imported_transactions: 5,
        revoked: true,
      },
    });
    expect(JSON.stringify(audit)).not.toMatch(/iban|token|identity/i);
  });

  it("stops before deletion when revocation fails", async () => {
    getBankDeletionImpactMock.mockResolvedValue(connectedImpact);
    disconnectBankConnectionMock.mockResolvedValue({ status: "error", message: "failed" });

    await expect(
      deleteBankConnectionAction(form({ connectionId: "bank-1", confirm: "yes" })),
    ).rejects.toThrow("redirect:/budget/bank/bank-1/delete?status=revoke_failed");
    expect(deleteBankConnectionRecordMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("skips provider revocation for an already disconnected connection", async () => {
    getBankDeletionImpactMock.mockResolvedValue({
      ...connectedImpact,
      connection: { ...connectedImpact.connection, status: "DISCONNECTED", hasIdentity: false },
      deleted: { connection: 1, accountLinks: 0, authorizationStates: 0, identity: 0 },
      willRevokeAtProvider: false,
    });

    await expect(
      deleteBankConnectionAction(form({ connectionId: "bank-1", confirm: "yes" })),
    ).rejects.toThrow("redirect:/budget/bank?bank=deleted");

    expect(disconnectBankConnectionMock).not.toHaveBeenCalled();
    expect(deleteBankConnectionRecordMock).toHaveBeenCalled();
  });
});
