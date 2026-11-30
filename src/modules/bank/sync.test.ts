import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Sync algorithm tests: mocked finAPI client and repository, no network and no
 * database. They pin the insert-only rules, the duplicate identity, tombstones, the
 * run lock and the persisted counters.
 */
const getFinApiConfigMock = vi.fn();
const createFinApiClientMock = vi.fn();
const findConnectionForWorkspaceMock = vi.fn();
const listBankLinksForSyncMock = vi.fn();
const claimBankSyncMock = vi.fn();
const releaseBankSyncMock = vi.fn();
const finishBankSyncMock = vi.fn();
const listIgnoredRefsMock = vi.fn();
const listTransactionsByExternalRefMock = vi.fn();
const listDuplicateCandidatesMock = vi.fn();
const createImportedTransactionsMock = vi.fn();
const markConnectionStatusMock = vi.fn();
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
  findConnectionForWorkspace: (...args: unknown[]) =>
    findConnectionForWorkspaceMock(...args),
  listBankLinksForSync: (...args: unknown[]) => listBankLinksForSyncMock(...args),
  claimBankSync: (...args: unknown[]) => claimBankSyncMock(...args),
  releaseBankSync: (...args: unknown[]) => releaseBankSyncMock(...args),
  finishBankSync: (...args: unknown[]) => finishBankSyncMock(...args),
  listIgnoredRefs: (...args: unknown[]) => listIgnoredRefsMock(...args),
  listTransactionsByExternalRef: (...args: unknown[]) =>
    listTransactionsByExternalRefMock(...args),
  listDuplicateCandidates: (...args: unknown[]) =>
    listDuplicateCandidatesMock(...args),
  createImportedTransactions: (...args: unknown[]) =>
    createImportedTransactionsMock(...args),
  markConnectionStatus: (...args: unknown[]) =>
    markConnectionStatusMock(...args),
}));

vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) =>
    recordAuditEventSafelyMock(...args),
}));

const { bankTransactionRef, synchroniseBankConnection } = await import("./sync");
const { FinApiError } = await import("./finapi-client");

const CONFIG = {
  clientId: "fictitious-client-id",
  clientSecret: "fictitious-client-secret",
  baseUrl: "https://sandbox.finapi.test",
  webFormBaseUrl: "https://webform-sandbox.finapi.test",
  redirectUrl: "https://dashboard.test/api/bank/callback",
  appBaseUrl: "https://dashboard.test",
  webFormRedirect: false,
};

const NOW = new Date("2026-11-30T10:00:00Z");

function connection(overrides: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    workspaceId: "ws-1",
    externalConnectionId: "1234",
    bankName: "Banque Fictive",
    status: "CONNECTED",
    authorisationExpiresAt: null,
    lastSyncedAt: null,
    lastSyncError: null,
    identity: { username: "stc_user", password: "fictitious-password" },
    ...overrides,
  };
}

function link(overrides: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    accountId: "acc-1",
    externalAccountId: "9001",
    maskedIban: "•••• 3000",
    currency: "EUR",
    accountName: "Compte courant",
    accountCurrency: "EUR",
    accountArchivedAt: null,
    ...overrides,
  };
}

function transaction(overrides: Record<string, unknown> = {}) {
  return {
    externalId: "tx-1",
    accountId: "9001",
    amount: "-12.50",
    currency: "EUR",
    purpose: "Courses",
    counterpartName: "Marchand",
    bankBookingDate: "2026-11-20",
    valueDate: "2026-11-19",
    isAdjustingEntry: false,
    ...overrides,
  };
}

function fakeClient() {
  return {
    listBanks: vi.fn(),
    listAccounts: vi.fn(),
    listTransactions: vi.fn(),
    listPendingTransactions: vi.fn(),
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

let client: ReturnType<typeof fakeClient>;

beforeEach(() => {
  client = fakeClient();
  client.createUserToken.mockResolvedValue("fictitious-user-token");
  client.listTransactions.mockResolvedValue({
    transactions: [transaction()],
    pagesRead: 1,
    truncated: false,
  });
  client.listPendingTransactions.mockResolvedValue({
    transactions: [],
    pagesRead: 1,
    truncated: false,
  });

  getFinApiConfigMock.mockReset().mockReturnValue(CONFIG);
  createFinApiClientMock.mockReset().mockReturnValue(client);
  findConnectionForWorkspaceMock.mockReset().mockResolvedValue(connection());
  listBankLinksForSyncMock.mockReset().mockResolvedValue([link()]);
  claimBankSyncMock.mockReset().mockResolvedValue({ status: "CLAIMED" });
  releaseBankSyncMock.mockReset().mockResolvedValue(undefined);
  finishBankSyncMock.mockReset().mockResolvedValue(undefined);
  listIgnoredRefsMock.mockReset().mockResolvedValue(new Set());
  listTransactionsByExternalRefMock.mockReset().mockResolvedValue([]);
  listDuplicateCandidatesMock
    .mockReset()
    .mockResolvedValue({ candidates: [], truncated: false });
  createImportedTransactionsMock
    .mockReset()
    .mockImplementation(async (rows: unknown[]) => rows.length);
  markConnectionStatusMock.mockReset().mockResolvedValue(undefined);
  recordAuditEventSafelyMock.mockReset().mockResolvedValue(undefined);
});

function run() {
  return synchroniseBankConnection({
    workspaceId: "ws-1",
    connectionId: "conn-1",
    dependencies: { now: NOW },
  });
}

describe("synchroniseBankConnection — nominal", () => {
  it("imports a booked transaction once and persists the counters", async () => {
    const result = await run();

    expect(result).toEqual({
      status: "SYNCHRONISED",
      lastSyncedAt: NOW,
      counters: {
        fetched: 1,
        created: 1,
        skippedDuplicates: 0,
        skippedPending: 0,
        skippedIgnored: 0,
        rejected: 0,
        failed: 0,
        changed: 0,
        duplicateScanTruncated: false,
      },
    });

    expect(createImportedTransactionsMock).toHaveBeenCalledWith([
      {
        workspaceId: "ws-1",
        accountId: "acc-1",
        type: "EXPENSE",
        label: "Marchand — Courses",
        amount: "-12.50",
        currency: "EUR",
        operationDate: new Date("2026-11-20T00:00:00Z"),
        externalRef: "finapi:9001:tx-1",
      },
    ]);
    expect(finishBankSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-1",
        lastSyncedAt: NOW,
        lastSyncError: null,
      }),
    );
    expect(releaseBankSyncMock).toHaveBeenCalledWith("conn-1");
  });

  it("queries an incremental window with a seven-day overlap", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ lastSyncedAt: new Date("2026-11-20T10:00:00Z") }),
    );

    await run();

    expect(client.listTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ minImportDate: "2026-11-13" }),
    );
  });

  it("counts pending transactions without importing them", async () => {
    client.listPendingTransactions.mockResolvedValue({
      transactions: [
        { externalId: "p-1", accountId: "9001" },
        { externalId: "p-2", accountId: "9001" },
      ],
      pagesRead: 1,
      truncated: false,
    });

    const result = await run();

    expect(result.status).toBe("SYNCHRONISED");
    expect(result.status === "SYNCHRONISED" && result.counters.skippedPending).toBe(2);
    expect(createImportedTransactionsMock).toHaveBeenCalledTimes(1);
  });
});

describe("synchroniseBankConnection — idempotency", () => {
  it("skips an existing external reference and never updates it", async () => {
    listTransactionsByExternalRefMock.mockResolvedValue([
      {
        externalRef: "finapi:9001:tx-1",
        label: "Marchand — Courses",
        amount: "-12.50",
        operationDate: new Date("2026-11-20T00:00:00Z"),
      },
    ]);

    const result = await run();

    expect(result.status).toBe("SYNCHRONISED");
    expect(result.status === "SYNCHRONISED" && result.counters.skippedDuplicates).toBe(1);
    expect(result.status === "SYNCHRONISED" && result.counters.created).toBe(0);
    expect(createImportedTransactionsMock).not.toHaveBeenCalled();
  });

  it("records a discrepancy when the bank changed an imported transaction", async () => {
    listTransactionsByExternalRefMock.mockResolvedValue([
      {
        externalRef: "finapi:9001:tx-1",
        label: "Marchand — Courses",
        amount: "-99.00",
        operationDate: new Date("2026-11-20T00:00:00Z"),
      },
    ]);

    const result = await run();

    expect(result.status === "SYNCHRONISED" && result.counters.changed).toBe(1);
    expect(result.status === "SYNCHRONISED" && result.counters.created).toBe(0);
    expect(createImportedTransactionsMock).not.toHaveBeenCalled();
  });

  it("skips a transaction deleted locally", async () => {
    listIgnoredRefsMock.mockResolvedValue(new Set(["finapi:9001:tx-1"]));

    const result = await run();

    expect(result.status === "SYNCHRONISED" && result.counters.skippedIgnored).toBe(1);
    expect(createImportedTransactionsMock).not.toHaveBeenCalled();
  });

  it("skips a manual or CSV duplicate with the same date, label and amount", async () => {
    listDuplicateCandidatesMock.mockResolvedValue({
      candidates: [
        {
          label: "Marchand —  Courses",
          amount: "-12.5",
          operationDate: new Date("2026-11-20T00:00:00Z"),
        },
      ],
      truncated: false,
    });

    const result = await run();

    expect(result.status === "SYNCHRONISED" && result.counters.skippedDuplicates).toBe(1);
    expect(createImportedTransactionsMock).not.toHaveBeenCalled();
  });

  it("imports using the external reference when the duplicate scan is truncated", async () => {
    listDuplicateCandidatesMock.mockResolvedValue({
      candidates: [],
      truncated: true,
    });

    const result = await run();

    expect(result.status === "SYNCHRONISED" && result.counters.created).toBe(1);
    expect(
      result.status === "SYNCHRONISED" &&
        result.counters.duplicateScanTruncated,
    ).toBe(true);
  });

  it("counts a row skipped by createMany as a duplicate", async () => {
    createImportedTransactionsMock.mockResolvedValue(0);

    const result = await run();

    expect(result.status === "SYNCHRONISED" && result.counters.created).toBe(0);
    expect(result.status === "SYNCHRONISED" && result.counters.skippedDuplicates).toBe(1);
  });
});

describe("synchroniseBankConnection — rejected rows", () => {
  it("rejects zero amounts, missing dates and adjusting entries", async () => {
    client.listTransactions.mockResolvedValue({
      transactions: [
        transaction({ externalId: "tx-zero", amount: "0.00" }),
        transaction({ externalId: "tx-no-date", bankBookingDate: null, valueDate: null }),
        transaction({ externalId: "tx-adjust", isAdjustingEntry: true }),
      ],
      pagesRead: 1,
      truncated: false,
    });

    const result = await run();

    expect(result.status === "SYNCHRONISED" && result.counters.fetched).toBe(3);
    expect(result.status === "SYNCHRONISED" && result.counters.rejected).toBe(3);
    expect(result.status === "SYNCHRONISED" && result.counters.created).toBe(0);
  });

  it("rejects a transaction in another currency than the mapped account", async () => {
    client.listTransactions.mockResolvedValue({
      transactions: [transaction({ currency: "USD" })],
      pagesRead: 1,
      truncated: false,
    });

    const result = await run();

    expect(result.status === "SYNCHRONISED" && result.counters.rejected).toBe(1);
    expect(createImportedTransactionsMock).not.toHaveBeenCalled();
  });

  it("refuses a mapping whose external and internal currencies differ", async () => {
    listBankLinksForSyncMock.mockResolvedValue([link({ accountCurrency: "USD" })]);

    const result = await run();

    expect(result).toMatchObject({ status: "PARTIAL", code: "CURRENCY_MISMATCH" });
    expect(client.listTransactions).not.toHaveBeenCalled();
  });

  it("refuses an archived internal account", async () => {
    listBankLinksForSyncMock.mockResolvedValue([
      link({ accountArchivedAt: new Date() }),
    ]);

    const result = await run();

    expect(result).toMatchObject({ status: "PARTIAL", code: "ACCOUNT_ARCHIVED" });
    expect(client.listTransactions).not.toHaveBeenCalled();
  });
});

describe("synchroniseBankConnection — run guards and failures", () => {
  it("skips when another run holds the connection", async () => {
    claimBankSyncMock.mockResolvedValue({ status: "RUNNING" });

    await expect(run()).resolves.toEqual({
      status: "SKIPPED",
      reason: "SKIPPED_RUNNING",
    });
    expect(client.createUserToken).not.toHaveBeenCalled();
  });

  it("skips an unmapped or disconnected connection", async () => {
    listBankLinksForSyncMock.mockResolvedValueOnce([]);
    await expect(run()).resolves.toEqual({ status: "SKIPPED", reason: "NO_MAPPING" });

    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "DISCONNECTED" }),
    );
    await expect(run()).resolves.toEqual({
      status: "SKIPPED",
      reason: "NOT_CONNECTED",
    });
  });

  it("reports a provider failure safely and releases the lock", async () => {
    client.listTransactions.mockRejectedValue(
      new FinApiError("NETWORK", "corps secret"),
    );

    const result = await run();

    expect(result).toMatchObject({ status: "PARTIAL", code: "NETWORK" });
    expect(result.status !== "SKIPPED" && result.counters.failed).toBe(1);
    expect(JSON.stringify(result)).not.toContain("corps secret");
    expect(finishBankSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({ lastSyncError: "NETWORK" }),
    );
    expect(releaseBankSyncMock).toHaveBeenCalledWith("conn-1");
  });

  it("reports a database write failure without affecting previous rows", async () => {
    createImportedTransactionsMock.mockRejectedValue(new Error("database down"));

    const result = await run();

    expect(result).toMatchObject({ status: "PARTIAL", code: "DB_WRITE_FAILED" });
    expect(result.status !== "SKIPPED" && result.counters.failed).toBe(1);
    expect(releaseBankSyncMock).toHaveBeenCalledWith("conn-1");
  });

  it("fails the run when the user token cannot be acquired", async () => {
    client.createUserToken.mockRejectedValue(
      new FinApiError("UNAUTHORIZED", "refus"),
    );

    const result = await run();

    expect(result).toMatchObject({ status: "FAILED", code: "UNAUTHORIZED" });
    expect(releaseBankSyncMock).toHaveBeenCalledWith("conn-1");
  });
});

describe("synchroniseBankConnection — trigger limits and reauthorisation", () => {
  it("applies the manual cooldown and reports it", async () => {
    claimBankSyncMock.mockResolvedValue({ status: "COOLDOWN" });

    const result = await synchroniseBankConnection({
      workspaceId: "ws-1",
      connectionId: "conn-1",
      dependencies: { now: NOW, trigger: "manual", actorId: "user-1" },
    });

    expect(result).toEqual({ status: "SKIPPED", reason: "REFRESH_COOLDOWN" });
    expect(claimBankSyncMock).toHaveBeenCalledWith("conn-1", NOW, {
      cooldownMs: 60_000,
    });
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("passes no cooldown for a scheduled run", async () => {
    await synchroniseBankConnection({
      workspaceId: "ws-1",
      connectionId: "conn-1",
      dependencies: { now: NOW, trigger: "scheduled", actorId: null },
    });

    expect(claimBankSyncMock).toHaveBeenCalledWith("conn-1", NOW, {
      cooldownMs: undefined,
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "bank.sync",
        outcome: "SUCCESS",
        metadata: expect.objectContaining({ trigger: "scheduled" }),
      }),
    );
  });

  it("reports the four-per-day provider cap", async () => {
    claimBankSyncMock.mockResolvedValue({ status: "DAILY_LIMIT" });

    await expect(run()).resolves.toEqual({
      status: "SKIPPED",
      reason: "DAILY_LIMIT",
    });
  });

  it("does not claim a connection already waiting for reauthorisation", async () => {
    findConnectionForWorkspaceMock.mockResolvedValue(
      connection({ status: "REAUTH_REQUIRED" }),
    );

    await expect(run()).resolves.toEqual({
      status: "SKIPPED",
      reason: "REAUTH_REQUIRED",
    });
    expect(claimBankSyncMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("marks the connection REAUTH_REQUIRED on a 401 and stops the other accounts", async () => {
    listBankLinksForSyncMock.mockResolvedValue([
      link(),
      link({ id: "link-2", accountId: "acc-2", externalAccountId: "9002" }),
    ]);
    client.listTransactions.mockRejectedValue(
      new FinApiError("UNAUTHORIZED", "refus"),
    );

    const result = await run();

    expect(result).toMatchObject({ status: "PARTIAL", code: "UNAUTHORIZED" });
    expect(client.listTransactions).toHaveBeenCalledTimes(1);
    expect(markConnectionStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-1",
        status: "REAUTH_REQUIRED",
        lastSyncError: "UNAUTHORIZED",
      }),
    );
    expect(finishBankSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({ lastSyncError: "UNAUTHORIZED" }),
    );
  });

  it("audits a completed run with counters and no label", async () => {
    const result = await run();

    expect(result.status).toBe("SYNCHRONISED");
    const [audit] = recordAuditEventSafelyMock.mock.calls[0] as [
      {
        action: string;
        outcome: string;
        metadata: Record<string, unknown>;
      },
    ];
    expect(audit.action).toBe("bank.sync");
    expect(audit.outcome).toBe("SUCCESS");
    expect(audit.metadata).toMatchObject({
      trigger: "scheduled",
      status: "SYNCHRONISED",
      created: 1,
    });
    expect(JSON.stringify(audit)).not.toContain("Marchand");
  });
});

describe("bankTransactionRef", () => {
  it("is the documented finAPI reference", () => {
    expect(bankTransactionRef("9001", "42")).toBe("finapi:9001:42");
  });
});
