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
}));

vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));

const {
  disconnectBankConnection,
  handleBankCallback,
  handleBankReturn,
  startConnectionAuthorization,
  startReauthorization,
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
