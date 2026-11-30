import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BankAuthorizationStateRecord,
  BankConnectionWithIdentity,
} from "./repository";

/**
 * Lifecycle tests with a mocked finAPI client and repository: no network and no
 * database. They pin the security-relevant decisions — state binding, refusal,
 * safe errors and the absence of credentials in the audit trail.
 */
const getFinApiConfigMock = vi.fn();
const createFinApiClientMock = vi.fn();
const createPendingConnectionMock = vi.fn();
const createAuthorizationStateMock = vi.fn();
const findConnectionForWorkspaceMock = vi.fn();
const findStateForCallbackMock = vi.fn();
const claimAuthorizationStateMock = vi.fn();
const finaliseConnectionMock = vi.fn();
const markConnectionStatusMock = vi.fn();
const markConnectionDisconnectedMock = vi.fn();
const findAccountForLinkMock = vi.fn();
const createBankAccountLinkMock = vi.fn();
const createAccountWithLinkMock = vi.fn();
const findLinkForWorkspaceMock = vi.fn();
const deleteBankAccountLinkMock = vi.fn();
const recordAuditEventSafelyMock = vi.fn();

vi.mock("./config", () => ({
  getFinApiConfig: () => getFinApiConfigMock(),
}));

vi.mock("./finapi-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./finapi-client")>();
  return {
    ...actual,
    createFinApiClient: (...args: unknown[]) => createFinApiClientMock(...args),
  };
});

vi.mock("./repository", () => ({
  createPendingConnection: (...args: unknown[]) => createPendingConnectionMock(...args),
  createAuthorizationState: (...args: unknown[]) => createAuthorizationStateMock(...args),
  findConnectionForWorkspace: (...args: unknown[]) => findConnectionForWorkspaceMock(...args),
  findStateForCallback: (...args: unknown[]) => findStateForCallbackMock(...args),
  claimAuthorizationState: (...args: unknown[]) => claimAuthorizationStateMock(...args),
  finaliseConnection: (...args: unknown[]) => finaliseConnectionMock(...args),
  markConnectionStatus: (...args: unknown[]) => markConnectionStatusMock(...args),
  markConnectionDisconnected: (...args: unknown[]) => markConnectionDisconnectedMock(...args),
  findAccountForLink: (...args: unknown[]) => findAccountForLinkMock(...args),
  createBankAccountLink: (...args: unknown[]) => createBankAccountLinkMock(...args),
  createAccountWithLink: (...args: unknown[]) => createAccountWithLinkMock(...args),
  findLinkForWorkspace: (...args: unknown[]) => findLinkForWorkspaceMock(...args),
  deleteBankAccountLink: (...args: unknown[]) => deleteBankAccountLinkMock(...args),
}));

vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));

const {
  disconnectBankConnection,
  handleBankCallback,
  handleBankReturn,
  listExternalAccountsForConnection,
  mapBankAccount,
  searchBanks,
  startConnectionAuthorization,
  startReauthorization,
  unmapBankAccount,
} = await import("./connection-service");
const { FinApiError } = await import("./finapi-client");

const CONFIG = {
  clientId: "fictitious-client-id",
  clientSecret: "fictitious-client-secret",
  baseUrl: "https://sandbox.finapi.test",
  webFormBaseUrl: "https://webform-sandbox.finapi.test",
  redirectUrl: "https://dashboard.test/api/bank/callback",
  appBaseUrl: "https://dashboard.test",
  webFormRedirect: true,
};

function fakeClient() {
  return {
    listBanks: vi.fn(),
    listAccounts: vi.fn(),
    getBank: vi.fn(),
    createUser: vi.fn(),
    createUserToken: vi.fn(),
    createBankConnectionImportWebForm: vi.fn(),
    createBankConnectionUpdateWebForm: vi.fn(),
    getWebForm: vi.fn(),
    getBankConnection: vi.fn(),
    deleteBankConnection: vi.fn(),
  };
}

function connection(
  overrides: Partial<BankConnectionWithIdentity> = {},
): BankConnectionWithIdentity {
  return {
    id: "conn-1",
    workspaceId: "ws-1",
    externalConnectionId: "1234",
    bankName: "Banque Fictive",
    status: "REAUTH_REQUIRED",
    authorisationExpiresAt: null,
    lastSyncedAt: null,
    lastSyncError: null,
    lastAttemptAt: null,
    lastRunCounters: null,
    identity: { username: "stc_user", password: "fictitious-password" },
    ...overrides,
  };
}

function state(
  overrides: Partial<BankAuthorizationStateRecord> = {},
): BankAuthorizationStateRecord {
  return {
    id: "state-1",
    workspaceId: "ws-1",
    userId: "user-1",
    sessionId: "session-1",
    connectionId: "conn-1",
    action: "CONNECT",
    webFormId: "web-form-1",
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
    connection: connection({ externalConnectionId: null, status: "PENDING" }),
    ...overrides,
  };
}

let client: ReturnType<typeof fakeClient>;

beforeEach(() => {
  client = fakeClient();
  getFinApiConfigMock.mockReset().mockReturnValue(CONFIG);
  createFinApiClientMock.mockReset().mockReturnValue(client);
  createPendingConnectionMock.mockReset().mockResolvedValue({ id: "conn-1" });
  createAuthorizationStateMock.mockReset().mockResolvedValue(undefined);
  findConnectionForWorkspaceMock.mockReset().mockResolvedValue(null);
  findStateForCallbackMock.mockReset().mockResolvedValue(null);
  claimAuthorizationStateMock.mockReset().mockResolvedValue(null);
  finaliseConnectionMock.mockReset().mockResolvedValue(undefined);
  markConnectionStatusMock.mockReset().mockResolvedValue(undefined);
  markConnectionDisconnectedMock.mockReset().mockResolvedValue(undefined);
  findAccountForLinkMock.mockReset().mockResolvedValue(null);
  createBankAccountLinkMock.mockReset().mockResolvedValue({ id: "link-1" });
  createAccountWithLinkMock
    .mockReset()
    .mockResolvedValue({ accountId: "acc-1", linkId: "link-1" });
  findLinkForWorkspaceMock.mockReset().mockResolvedValue(null);
  deleteBankAccountLinkMock.mockReset().mockResolvedValue(undefined);
  recordAuditEventSafelyMock.mockReset().mockResolvedValue(undefined);
});

describe("startConnectionAuthorization", () => {
  it("creates the identity, the hosted form, the PENDING connection and the state", async () => {
    client.getBank.mockResolvedValue({
      externalId: "280001",
      name: "Banque Fictive",
      bankCode: null,
      bic: null,
      city: null,
    });
    client.createUser.mockResolvedValue(undefined);
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.createBankConnectionImportWebForm.mockResolvedValue({
      id: "web-form-1",
      url: "https://webform-sandbox.finapi.test/wf/1",
      status: "NOT_YET_OPENED",
      expiresAt: new Date("2026-12-25T12:00:00Z"),
      bankConnectionId: null,
    });

    const result = await startConnectionAuthorization({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      bankId: "280001",
    });

    expect(result).toEqual({
      status: "ok",
      url: "https://webform-sandbox.finapi.test/wf/1",
    });
    expect(createPendingConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        bankName: "Banque Fictive",
        authorisationExpiresAt: new Date("2026-12-25T12:00:00Z"),
      }),
    );

    const [formInput] = client.createBankConnectionImportWebForm.mock.calls[0] as [
      { callbackUrl: string; redirectUrl: string; bankId: string },
    ];
    expect(formInput.bankId).toBe("280001");
    expect(formInput.callbackUrl).toContain(
      "https://dashboard.test/api/bank/callback?state=",
    );
    expect(formInput.redirectUrl).toContain(
      "https://dashboard.test/api/bank/return?state=",
    );

    const [stateInput] = createAuthorizationStateMock.mock.calls[0] as [
      { action: string; connectionId: string; workspaceId: string },
    ];
    expect(stateInput).toMatchObject({
      action: "CONNECT",
      connectionId: "conn-1",
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      webFormId: "web-form-1",
    });

    // Neither the generated username nor the password reaches the audit trail.
    const createdUser = client.createUser.mock.calls[0][0] as {
      username: string;
      password: string;
    };
    const auditJson = JSON.stringify(recordAuditEventSafelyMock.mock.calls);
    expect(auditJson).not.toContain(createdUser.password);
    expect(auditJson).not.toContain(createdUser.username);
  });

  it("stays disabled when the configuration is absent", async () => {
    getFinApiConfigMock.mockReturnValue(null);

    const result = await startConnectionAuthorization({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      bankId: "280001",
    });

    expect(result.status).toBe("error");
    expect(createFinApiClientMock).not.toHaveBeenCalled();
  });

  it("omits the browser redirect when the license is UNLICENSED", async () => {
    getFinApiConfigMock.mockReturnValue({ ...CONFIG, webFormRedirect: false });
    client.getBank.mockResolvedValue({
      externalId: "280001",
      name: "Banque Fictive",
      bankCode: null,
      bic: null,
      city: null,
    });
    client.createUser.mockResolvedValue(undefined);
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.createBankConnectionImportWebForm.mockResolvedValue({
      id: "web-form-1",
      url: "https://webform-sandbox.finapi.test/wf/1",
      status: "NOT_YET_OPENED",
      expiresAt: null,
      bankConnectionId: null,
    });

    await startConnectionAuthorization({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      bankId: "280001",
    });

    const [formInput] = client.createBankConnectionImportWebForm.mock.calls[0] as [
      { redirectUrl?: string; callbackUrl: string },
    ];
    expect(formInput.redirectUrl).toBeUndefined();
    expect(formInput.callbackUrl).toContain("/api/bank/callback?state=");
  });

  it("reports a safe failure without leaking the finAPI error", async () => {
    client.getBank.mockRejectedValue(
      new FinApiError("NETWORK", "Le fournisseur renvoie un corps secret"),
    );

    const result = await startConnectionAuthorization({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      bankId: "280001",
    });

    expect(result.status).toBe("error");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.connect",
        outcome: "FAILED",
        metadata: { phase: "started", code: "NETWORK" },
      }),
    );
  });
});

describe("startReauthorization", () => {
  it("creates an update form for a connection needing new consent", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(connection());
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.createBankConnectionUpdateWebForm.mockResolvedValue({
      id: "web-form-2",
      url: "https://webform-sandbox.finapi.test/wf/2",
      status: "NOT_YET_OPENED",
      expiresAt: null,
      bankConnectionId: null,
    });

    const result = await startReauthorization({
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      connectionId: "conn-1",
    });

    expect(result).toEqual({
      status: "ok",
      url: "https://webform-sandbox.finapi.test/wf/2",
    });
    expect(client.createBankConnectionUpdateWebForm).toHaveBeenCalledWith(
      expect.objectContaining({ bankConnectionId: "1234" }),
    );
    expect(createAuthorizationStateMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "REAUTHORIZE", connectionId: "conn-1" }),
    );
  });

  it("refuses an unknown or healthy connection", async () => {
    await expect(
      startReauthorization({
        workspaceId: "ws-1",
        userId: "user-1",
        sessionId: "session-1",
        connectionId: "conn-1",
      }),
    ).resolves.toMatchObject({ status: "error" });

    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "CONNECTED" }),
    );

    await expect(
      startReauthorization({
        workspaceId: "ws-1",
        userId: "user-1",
        sessionId: "session-1",
        connectionId: "conn-1",
      }),
    ).resolves.toMatchObject({ status: "error" });

    expect(client.createUserToken).not.toHaveBeenCalled();
  });
});

describe("handleBankCallback", () => {
  it("ignores an unknown or expired state", async () => {
    await expect(
      handleBankCallback({
        stateId: "state-1",
        payload: { webFormId: "web-form-1", status: "COMPLETED" },
      }),
    ).resolves.toBeNull();

    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses a callback naming another hosted form", async () => {
    findStateForCallbackMock.mockResolvedValue(state());

    const result = await handleBankCallback({
      stateId: "state-1",
      payload: { webFormId: "web-form-other", status: "COMPLETED" },
    });

    expect(result).toBeNull();
    expect(finaliseConnectionMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.access_refused",
        entityType: "BANK_CONNECTION",
        outcome: "REFUSED",
        metadata: { phase: "callback", code: "STATE_MISMATCH" },
      }),
    );
  });

  it("resolves a completed form and stores the connection", async () => {
    findStateForCallbackMock.mockResolvedValue(state());
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.getBankConnection.mockResolvedValue({
      externalId: "1234",
      bankId: "280001",
      bankName: "Banque Fictive",
      status: "UPDATED",
      authorisationExpiresAt: new Date("2026-12-25T12:00:00Z"),
    });

    const result = await handleBankCallback({
      stateId: "state-1",
      payload: {
        webFormId: "web-form-1",
        status: "COMPLETED",
        bankConnectionId: 1234,
      },
    });

    expect(result).toEqual({ status: "CONNECTED", connectionId: "conn-1" });
    expect(finaliseConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-1",
        workspaceId: "ws-1",
        externalConnectionId: "1234",
        status: "CONNECTED",
      }),
    );
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.connect",
        outcome: "SUCCESS",
        metadata: { phase: "finalised", status: "CONNECTED" },
      }),
    );
  });

  it("puts an existing connection back into REAUTH_REQUIRED when the form expires", async () => {
    findStateForCallbackMock.mockResolvedValue(
      state({ action: "REAUTHORIZE" }),
    );

    const result = await handleBankCallback({
      stateId: "state-1",
      payload: { webFormId: "web-form-1", status: "EXPIRED" },
    });

    expect(result).toEqual({
      status: "REAUTH_REQUIRED",
      connectionId: "conn-1",
    });
    expect(markConnectionStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "REAUTH_REQUIRED" }),
    );
    expect(finaliseConnectionMock).not.toHaveBeenCalled();
    // A known failure needs no finAPI call.
    expect(client.createUserToken).not.toHaveBeenCalled();
  });

  it("marks a first connection as failed when its form expires", async () => {
    findStateForCallbackMock.mockResolvedValue(state());

    const result = await handleBankCallback({
      stateId: "state-1",
      payload: { webFormId: "web-form-1", status: "EXPIRED" },
    });

    expect(result).toMatchObject({
      status: "ERROR",
      connectionId: "conn-1",
    });
    expect(markConnectionStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ERROR" }),
    );
  });

  it("re-reads a COMPLETED_WITH_ERROR form that completed moments later", async () => {
    findStateForCallbackMock.mockResolvedValue(state());
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.getWebForm.mockResolvedValue({
      id: "web-form-1",
      url: "https://webform-sandbox.finapi.test/wf/1",
      status: "COMPLETED",
      expiresAt: null,
      bankConnectionId: "1234",
    });
    client.getBankConnection.mockResolvedValue({
      externalId: "1234",
      bankId: "280001",
      bankName: "Banque Fictive",
      status: "UPDATED",
      authorisationExpiresAt: null,
    });

    const result = await handleBankCallback({
      stateId: "state-1",
      payload: {
        webFormId: "web-form-1",
        status: "COMPLETED_WITH_ERROR",
      },
    });

    expect(result).toEqual({ status: "CONNECTED", connectionId: "conn-1" });
    expect(client.getWebForm).toHaveBeenCalledWith({
      userToken: "fictitious-user-token",
      webFormId: "web-form-1",
    });
    expect(finaliseConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({ externalConnectionId: "1234", status: "CONNECTED" }),
    );
  });

  it("stores a safe error when finAPI cannot be read", async () => {
    findStateForCallbackMock.mockResolvedValue(state());
    client.createUserToken.mockRejectedValue(new FinApiError("UNAUTHORIZED", "refus"));

    const result = await handleBankCallback({
      stateId: "state-1",
      payload: {
        webFormId: "web-form-1",
        status: "COMPLETED",
        bankConnectionId: 1234,
      },
    });

    expect(result).toMatchObject({
      status: "ERROR",
      connectionId: "conn-1",
    });
    expect(markConnectionStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ERROR", lastSyncError: "UNAUTHORIZED" }),
    );
    const auditJson = JSON.stringify(recordAuditEventSafelyMock.mock.calls);
    expect(auditJson).not.toContain("refus");
  });
});

describe("handleBankReturn", () => {
  it("refuses a replayed or foreign state", async () => {
    const result = await handleBankReturn({
      stateId: "state-1",
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
    });

    expect(result).toBeNull();
  });

  it("returns PENDING when the hosted form is not finalised yet", async () => {
    claimAuthorizationStateMock.mockResolvedValue(state());
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.getWebForm.mockResolvedValue({
      id: "web-form-1",
      url: "https://webform-sandbox.finapi.test/wf/1",
      status: "NOT_YET_OPENED",
      expiresAt: null,
      bankConnectionId: null,
    });

    const result = await handleBankReturn({
      stateId: "state-1",
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
    });

    expect(result).toEqual({ status: "PENDING", connectionId: "conn-1" });
    expect(finaliseConnectionMock).not.toHaveBeenCalled();
  });
});

describe("disconnectBankConnection", () => {
  it("revokes at finAPI, then forgets the credentials locally", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(connection());
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.deleteBankConnection.mockResolvedValue(undefined);

    const result = await disconnectBankConnection({
      workspaceId: "ws-1",
      userId: "user-1",
      connectionId: "conn-1",
    });

    expect(result).toEqual({ status: "ok" });
    expect(client.deleteBankConnection).toHaveBeenCalledWith({
      userToken: "fictitious-user-token",
      externalConnectionId: "1234",
    });
    expect(markConnectionDisconnectedMock).toHaveBeenCalledWith("conn-1");
  });

  it("treats an already-revoked connection as success", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(connection());
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.deleteBankConnection.mockRejectedValue(
      new FinApiError("NOT_FOUND", "déjà révoquée"),
    );

    const result = await disconnectBankConnection({
      workspaceId: "ws-1",
      userId: "user-1",
      connectionId: "conn-1",
    });

    expect(result).toEqual({ status: "ok" });
    expect(markConnectionDisconnectedMock).toHaveBeenCalledWith("conn-1");
  });

  it("keeps the credentials when revocation fails, so the owner can retry", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(connection());
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.deleteBankConnection.mockRejectedValue(
      new FinApiError("NETWORK", "injoignable"),
    );

    const result = await disconnectBankConnection({
      workspaceId: "ws-1",
      userId: "user-1",
      connectionId: "conn-1",
    });

    expect(result.status).toBe("error");
    expect(markConnectionDisconnectedMock).not.toHaveBeenCalled();
    expect(markConnectionStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ERROR", lastSyncError: "NETWORK" }),
    );
  });

  it("disconnects locally when no identity is readable", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ identity: null }),
    );

    const result = await disconnectBankConnection({
      workspaceId: "ws-1",
      userId: "user-1",
      connectionId: "conn-1",
    });

    expect(result).toEqual({ status: "ok" });
    expect(client.deleteBankConnection).not.toHaveBeenCalled();
    expect(markConnectionDisconnectedMock).toHaveBeenCalledWith("conn-1");
  });

  it("refuses an unknown connection", async () => {
    await expect(
      disconnectBankConnection({
        workspaceId: "ws-1",
        userId: "user-1",
        connectionId: "conn-other",
      }),
    ).resolves.toMatchObject({ status: "error" });
    expect(markConnectionDisconnectedMock).not.toHaveBeenCalled();
  });
});

function externalAccount(overrides: Record<string, unknown> = {}) {
  return {
    externalId: "9001",
    maskedIban: "•••• 3000",
    currency: "EUR",
    type: "CHECKING",
    ...overrides,
  };
}

describe("listExternalAccountsForConnection", () => {
  it("returns the accounts with a masked identifier and a suggested type", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "CONNECTED" }),
    );
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.listAccounts.mockResolvedValue({
      accounts: [externalAccount(), externalAccount({ externalId: "9002", type: "SAVINGS" })],
      pagesRead: 1,
      truncated: false,
    });

    const result = await listExternalAccountsForConnection({
      workspaceId: "ws-1",
      connectionId: "conn-1",
    });

    expect(client.listAccounts).toHaveBeenCalledWith({
      userToken: "fictitious-user-token",
      bankConnectionId: "1234",
      pageSize: 100,
      maxPages: 5,
    });
    expect(result).toEqual({
      status: "ok",
      accounts: [
        {
          externalId: "9001",
          maskedIban: "•••• 3000",
          currency: "EUR",
          suggestedType: "CHECKING",
        },
        {
          externalId: "9002",
          maskedIban: "•••• 3000",
          currency: "EUR",
          suggestedType: "SAVINGS",
        },
      ],
      truncated: false,
    });
  });

  it("refuses a connection that is not connected, unknown or whose identity is unreadable", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(null);

    await expect(
      listExternalAccountsForConnection({
        workspaceId: "ws-1",
        connectionId: "conn-other",
      }),
    ).resolves.toEqual({ status: "error", code: "NOT_FOUND" });

    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "REAUTH_REQUIRED" }),
    );

    await expect(
      listExternalAccountsForConnection({
        workspaceId: "ws-1",
        connectionId: "conn-1",
      }),
    ).resolves.toEqual({ status: "error", code: "NOT_CONNECTED" });
    expect(client.createUserToken).not.toHaveBeenCalled();

    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "CONNECTED", identity: null }),
    );

    await expect(
      listExternalAccountsForConnection({
        workspaceId: "ws-1",
        connectionId: "conn-1",
      }),
    ).resolves.toEqual({ status: "error", code: "IDENTITY_UNREADABLE" });
  });

  it("maps a provider failure to a safe code", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "CONNECTED" }),
    );
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.listAccounts.mockRejectedValue(
      new FinApiError("RATE_LIMITED", "quota"),
    );

    await expect(
      listExternalAccountsForConnection({
        workspaceId: "ws-1",
        connectionId: "conn-1",
      }),
    ).resolves.toEqual({ status: "error", code: "RATE_LIMITED" });
  });
});

describe("mapBankAccount", () => {
  beforeEach(() => {
    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "CONNECTED" }),
    );
    client.createUserToken.mockResolvedValue("fictitious-user-token");
    client.listAccounts.mockResolvedValue({
      accounts: [externalAccount()],
      pagesRead: 1,
      truncated: false,
    });
    findAccountForLinkMock.mockResolvedValue({
      id: "acc-1",
      name: "Compte courant",
      currency: "EUR",
      archivedAt: null,
    });
  });

  it("links an existing account using the currency and mask read from finAPI", async () => {
    const result = await mapBankAccount({
      mode: "existing",
      connectionId: "conn-1",
      externalAccountId: "9001",
      accountId: "acc-1",
      workspaceId: "ws-1",
      userId: "user-1",
    });

    expect(result).toEqual({ status: "ok", message: "Compte bancaire lié." });
    expect(createBankAccountLinkMock).toHaveBeenCalledWith({
      connectionId: "conn-1",
      accountId: "acc-1",
      externalAccountId: "9001",
      maskedIban: "•••• 3000",
      currency: "EUR",
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.link_account",
        outcome: "SUCCESS",
        metadata: { mode: "existing", status: "CONNECTED" },
      }),
    );
  });

  it("refuses a currency mismatch instead of converting", async () => {
    findAccountForLinkMock.mockResolvedValue({
      id: "acc-1",
      name: "Compte en dollars",
      currency: "USD",
      archivedAt: null,
    });

    const result = await mapBankAccount({
      mode: "existing",
      connectionId: "conn-1",
      externalAccountId: "9001",
      accountId: "acc-1",
      workspaceId: "ws-1",
      userId: "user-1",
    });

    expect(result).toMatchObject({
      status: "invalid",
      fieldErrors: { accountId: [expect.stringContaining("Aucune conversion")] },
    });
    expect(createBankAccountLinkMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.link_account",
        outcome: "REFUSED",
        metadata: { mode: "existing", code: "CURRENCY_MISMATCH" },
      }),
    );
  });

  it("refuses an archived internal account", async () => {
    findAccountForLinkMock.mockResolvedValue({
      id: "acc-1",
      name: "Ancien compte",
      currency: "EUR",
      archivedAt: new Date(),
    });

    const result = await mapBankAccount({
      mode: "existing",
      connectionId: "conn-1",
      externalAccountId: "9001",
      accountId: "acc-1",
      workspaceId: "ws-1",
      userId: "user-1",
    });

    expect(result).toMatchObject({
      status: "invalid",
      fieldErrors: { accountId: [expect.stringContaining("archivé")] },
    });
    expect(createBankAccountLinkMock).not.toHaveBeenCalled();
  });

  it("creates a new account in the external account's currency", async () => {
    const result = await mapBankAccount({
      mode: "new",
      connectionId: "conn-1",
      externalAccountId: "9001",
      name: "Compte courant",
      type: "CHECKING",
      workspaceId: "ws-1",
      userId: "user-1",
    });

    expect(result).toEqual({ status: "ok", message: "Compte bancaire lié." });
    expect(createAccountWithLinkMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      name: "Compte courant",
      type: "CHECKING",
      currency: "EUR",
      connectionId: "conn-1",
      externalAccountId: "9001",
      maskedIban: "•••• 3000",
    });
  });

  it("refuses an external account id that finAPI did not return", async () => {
    const result = await mapBankAccount({
      mode: "existing",
      connectionId: "conn-1",
      externalAccountId: "unknown",
      accountId: "acc-1",
      workspaceId: "ws-1",
      userId: "user-1",
    });

    expect(result).toMatchObject({
      status: "invalid",
      fieldErrors: { externalAccountId: [expect.any(String)] },
    });
    expect(createBankAccountLinkMock).not.toHaveBeenCalled();
  });

  it("refuses an unknown or cross-workspace connection before reading finAPI", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(null);

    const result = await mapBankAccount({
      mode: "existing",
      connectionId: "conn-other",
      externalAccountId: "9001",
      accountId: "acc-1",
      workspaceId: "ws-1",
      userId: "user-1",
    });

    expect(result).toMatchObject({
      status: "invalid",
      fieldErrors: { connectionId: [expect.any(String)] },
    });
    expect(client.createUserToken).not.toHaveBeenCalled();
    expect(createBankAccountLinkMock).not.toHaveBeenCalled();
  });

  it("refuses a disconnected workspace connection before reading finAPI", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "REAUTH_REQUIRED" }),
    );

    const result = await mapBankAccount({
      mode: "existing",
      connectionId: "conn-1",
      externalAccountId: "9001",
      accountId: "acc-1",
      workspaceId: "ws-1",
      userId: "user-1",
    });

    expect(result).toMatchObject({ status: "invalid" });
    expect(client.createUserToken).not.toHaveBeenCalled();
    expect(createBankAccountLinkMock).not.toHaveBeenCalled();
  });
});

describe("unmapBankAccount", () => {
  it("deletes the link only, keeping the account and its transactions", async () => {
    findLinkForWorkspaceMock.mockResolvedValue({
      id: "link-1",
      connectionId: "conn-1",
      accountId: "acc-1",
    });

    const result = await unmapBankAccount({
      workspaceId: "ws-1",
      userId: "user-1",
      linkId: "link-1",
    });

    expect(result).toEqual({
      status: "ok",
      message: "Compte délié. Les opérations importées restent enregistrées.",
    });
    expect(deleteBankAccountLinkMock).toHaveBeenCalledWith("link-1");
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.unlink_account",
        outcome: "SUCCESS",
        metadata: { status: "UNMAPPED" },
      }),
    );
  });

  it("refuses an unknown or cross-workspace link", async () => {
    const result = await unmapBankAccount({
      workspaceId: "ws-1",
      userId: "user-1",
      linkId: "link-other",
    });

    expect(result.status).toBe("invalid");
    expect(deleteBankAccountLinkMock).not.toHaveBeenCalled();
  });

  it("reports a write failure without deleting anything else", async () => {
    findLinkForWorkspaceMock.mockResolvedValue({
      id: "link-1",
      connectionId: "conn-1",
      accountId: "acc-1",
    });
    deleteBankAccountLinkMock.mockRejectedValue(new Error("database down"));

    const result = await unmapBankAccount({
      workspaceId: "ws-1",
      userId: "user-1",
      linkId: "link-1",
    });

    expect(result.status).toBe("error");
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.unlink_account",
        outcome: "FAILED",
      }),
    );
  });
});

describe("searchBanks", () => {
  it("returns only identifiers and names", async () => {
    client.listBanks.mockResolvedValue({
      banks: [
        {
          externalId: "280001",
          name: "Banque Fictive",
          bankCode: null,
          bic: null,
          city: null,
        },
      ],
      pagesRead: 1,
      truncated: false,
    });

    await expect(searchBanks("Banque")).resolves.toEqual({
      status: "ok",
      banks: [{ externalId: "280001", name: "Banque Fictive" }],
    });
  });

  it("stays disabled when the configuration is absent", async () => {
    getFinApiConfigMock.mockReturnValue(null);

    await expect(searchBanks("Banque")).resolves.toMatchObject({
      status: "error",
    });
    expect(client.listBanks).not.toHaveBeenCalled();
  });
});
