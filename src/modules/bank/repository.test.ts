import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "@/lib/crypto";

/**
 * Repository tests: what matters is the data handed to Prisma and the fact that
 * credentials never leave encrypted. The database is mocked.
 */
const connectionCreate = vi.fn();
const connectionFindFirst = vi.fn();
const connectionFindUnique = vi.fn();
const connectionFindMany = vi.fn();
const connectionUpdate = vi.fn();
const connectionUpdateMany = vi.fn();
const identityDeleteMany = vi.fn();
const stateCreate = vi.fn();
const stateFindFirst = vi.fn();
const stateUpdateMany = vi.fn();
const stateFindUnique = vi.fn();
const accountFindFirst = vi.fn();
const accountCreate = vi.fn();
const linkCreate = vi.fn();
const linkFindFirst = vi.fn();
const linkFindMany = vi.fn();
const linkDelete = vi.fn();
const ignoredFindMany = vi.fn();
const ignoredCreateMany = vi.fn();
const transactionFindMany = vi.fn();
const transactionCreateMany = vi.fn();
const transaction = vi.fn(async (argument: unknown) =>
  typeof argument === "function"
    ? (argument as (tx: unknown) => Promise<unknown>)(prisma)
    : Promise.all(argument as unknown[]),
);

const prisma = {
  bankConnection: {
    create: (...args: unknown[]) => connectionCreate(...args),
    findFirst: (...args: unknown[]) => connectionFindFirst(...args),
    findUnique: (...args: unknown[]) => connectionFindUnique(...args),
    findMany: (...args: unknown[]) => connectionFindMany(...args),
    update: (...args: unknown[]) => connectionUpdate(...args),
    updateMany: (...args: unknown[]) => connectionUpdateMany(...args),
  },
  bankIdentity: {
    deleteMany: (...args: unknown[]) => identityDeleteMany(...args),
  },
  bankAuthorizationState: {
    create: (...args: unknown[]) => stateCreate(...args),
    findFirst: (...args: unknown[]) => stateFindFirst(...args),
    updateMany: (...args: unknown[]) => stateUpdateMany(...args),
    findUnique: (...args: unknown[]) => stateFindUnique(...args),
  },
  account: {
    create: (...args: unknown[]) => accountCreate(...args),
    findFirst: (...args: unknown[]) => accountFindFirst(...args),
  },
  bankAccountLink: {
    create: (...args: unknown[]) => linkCreate(...args),
    findFirst: (...args: unknown[]) => linkFindFirst(...args),
    findMany: (...args: unknown[]) => linkFindMany(...args),
    delete: (...args: unknown[]) => linkDelete(...args),
  },
  bankIgnoredTransaction: {
    findMany: (...args: unknown[]) => ignoredFindMany(...args),
    createMany: (...args: unknown[]) => ignoredCreateMany(...args),
  },
  transaction: {
    findMany: (...args: unknown[]) => transactionFindMany(...args),
    createMany: (...args: unknown[]) => transactionCreateMany(...args),
  },
  $transaction: (argument: unknown) => transaction(argument),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));
vi.mock("@/lib/env", () => ({
  getServerEnv: () => ({
    INTEGRATION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  }),
}));

const {
  claimAuthorizationState,
  claimBankSync,
  createAccountWithLink,
  createAuthorizationState,
  createBankAccountLink,
  createImportedTransactions,
  createPendingConnection,
  deleteBankAccountLink,
  finaliseConnection,
  findAccountForLink,
  findConnectionForWorkspace,
  findConnectionWorkspace,
  findLinkForWorkspace,
  findStateForCallback,
  finishBankSync,
  listBankConnectionsWithLinks,
  listBankLinksForSync,
  listConnectionsForScheduledSync,
  listDuplicateCandidates,
  listIgnoredRefs,
  listTransactionsByExternalRef,
  markConnectionDisconnected,
  markConnectionStatus,
  releaseBankSync,
} = await import("./repository");

const KEY = Buffer.alloc(32, 7);

function identityCiphertexts() {
  return {
    usernameCiphertext: encryptSecret("stc_user", KEY),
    passwordCiphertext: encryptSecret("fictitious-password", KEY),
  };
}

function connectionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    workspaceId: "ws-1",
    externalConnectionId: null,
    bankName: "Banque Fictive",
    status: "PENDING",
    authorisationExpiresAt: null,
    lastSyncedAt: null,
    lastSyncError: null,
    identity: identityCiphertexts(),
    ...overrides,
  };
}

function stateRow(overrides: Record<string, unknown> = {}) {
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
    connection: connectionRow(),
    ...overrides,
  };
}

beforeEach(() => {
  connectionCreate.mockReset().mockResolvedValue({ id: "conn-1" });
  connectionFindFirst.mockReset().mockResolvedValue(null);
  connectionFindUnique.mockReset().mockResolvedValue(null);
  connectionFindMany.mockReset().mockResolvedValue([]);
  connectionUpdate.mockReset().mockResolvedValue({ id: "conn-1" });
  identityDeleteMany.mockReset().mockResolvedValue({ count: 1 });
  stateCreate.mockReset().mockResolvedValue({ id: "state-1" });
  stateFindFirst.mockReset().mockResolvedValue(null);
  stateUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  stateFindUnique.mockReset().mockResolvedValue(stateRow());
  accountFindFirst.mockReset().mockResolvedValue(null);
  accountCreate.mockReset().mockResolvedValue({ id: "acc-1" });
  linkCreate.mockReset().mockResolvedValue({ id: "link-1" });
  linkFindFirst.mockReset().mockResolvedValue(null);
  linkFindMany.mockReset().mockResolvedValue([]);
  linkDelete.mockReset().mockResolvedValue({ id: "link-1" });
  connectionUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  ignoredFindMany.mockReset().mockResolvedValue([]);
  ignoredCreateMany.mockReset().mockResolvedValue({ count: 0 });
  transactionFindMany.mockReset().mockResolvedValue([]);
  transactionCreateMany.mockReset().mockResolvedValue({ count: 0 });
  transaction.mockClear();
});

describe("createPendingConnection", () => {
  it("stores encrypted credentials in the workspace, never in clear text", async () => {
    await createPendingConnection({
      workspaceId: "ws-1",
      bankName: "Banque Fictive",
      username: "stc_user",
      password: "fictitious-password",
      authorisationExpiresAt: new Date("2026-12-25T12:00:00Z"),
    });

    const [call] = connectionCreate.mock.calls[0] as [
      { data: { identity: { create: Record<string, string> } } },
    ];
    const created = call.data.identity.create;

    expect(call.data).toMatchObject({
      workspaceId: "ws-1",
      bankName: "Banque Fictive",
      status: "PENDING",
      authorisationExpiresAt: new Date("2026-12-25T12:00:00Z"),
    });
    expect(created.usernameCiphertext).not.toBe("stc_user");
    expect(created.passwordCiphertext).not.toBe("fictitious-password");
    expect(decryptSecret(created.usernameCiphertext, KEY)).toBe("stc_user");
    expect(decryptSecret(created.passwordCiphertext, KEY)).toBe("fictitious-password");
  });
});

describe("findConnectionForWorkspace", () => {
  it("scopes the lookup by workspace and decrypts the identity", async () => {
    connectionFindFirst.mockResolvedValue(connectionRow());

    const connection = await findConnectionForWorkspace("ws-1", "conn-1");

    expect(connectionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "conn-1", workspaceId: "ws-1" } }),
    );
    expect(connection).toMatchObject({
      id: "conn-1",
      workspaceId: "ws-1",
      identity: { username: "stc_user", password: "fictitious-password" },
    });
  });

  it("returns a null identity when the credential cannot be decrypted", async () => {
    connectionFindFirst.mockResolvedValue(
      connectionRow({
        identity: {
          usernameCiphertext: "tampered",
          passwordCiphertext: "tampered",
        },
      }),
    );

    const connection = await findConnectionForWorkspace("ws-1", "conn-1");

    expect(connection?.identity).toBeNull();
  });
});

describe("authorisation states", () => {
  it("creates a state bound to session, user, workspace and connection", async () => {
    const expiresAt = new Date("2026-11-25T12:30:00Z");

    await createAuthorizationState({
      id: "state-1",
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      connectionId: "conn-1",
      action: "CONNECT",
      webFormId: "web-form-1",
      expiresAt,
    });

    expect(stateCreate).toHaveBeenCalledWith({
      data: {
        id: "state-1",
        workspaceId: "ws-1",
        userId: "user-1",
        sessionId: "session-1",
        connectionId: "conn-1",
        action: "CONNECT",
        webFormId: "web-form-1",
        expiresAt,
      },
    });
  });

  it("hides an expired state from the server callback", async () => {
    await findStateForCallback("unknown");

    const [call] = stateFindFirst.mock.calls[0] as [
      { where: Record<string, unknown> },
    ];
    expect(call.where).toMatchObject({ id: "unknown" });
    expect(call.where.expiresAt).toMatchObject({ gt: expect.any(Date) });
  });

  it("claims a state only once, for the same session and workspace", async () => {
    const claimed = await claimAuthorizationState({
      id: "state-1",
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
    });

    const [claimCall] = stateUpdateMany.mock.calls[0] as [
      { where: Record<string, unknown>; data: { usedAt: Date } },
    ];
    expect(claimCall.where).toMatchObject({
      id: "state-1",
      workspaceId: "ws-1",
      userId: "user-1",
      sessionId: "session-1",
      usedAt: null,
    });
    expect(claimCall.where.expiresAt).toMatchObject({ gt: expect.any(Date) });
    expect(claimCall.data.usedAt).toBeInstanceOf(Date);
    expect(claimed?.connection.identity?.username).toBe("stc_user");
  });

  it("refuses a replayed, foreign or expired state", async () => {
    stateUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      claimAuthorizationState({
        id: "state-1",
        workspaceId: "ws-1",
        userId: "user-1",
        sessionId: "session-1",
      }),
    ).resolves.toBeNull();
    expect(stateFindUnique).not.toHaveBeenCalled();
  });
});

describe("finaliseConnection", () => {
  it("attaches the external identifier and the final status", async () => {
    await finaliseConnection({
      connectionId: "conn-1",
      workspaceId: "ws-1",
      externalConnectionId: "1234",
      bankName: "Banque Fictive",
      status: "CONNECTED",
      authorisationExpiresAt: new Date("2026-12-25T12:00:00Z"),
    });

    expect(connectionUpdate).toHaveBeenCalledWith({
      where: { id: "conn-1" },
      data: expect.objectContaining({
        externalConnectionId: "1234",
        status: "CONNECTED",
        bankName: "Banque Fictive",
        lastSyncError: null,
      }),
    });
  });

  it("keeps the first row when a duplicate flow reaches the same external id", async () => {
    connectionFindFirst.mockResolvedValue({ id: "conn-owner" });

    await finaliseConnection({
      connectionId: "conn-duplicate",
      workspaceId: "ws-1",
      externalConnectionId: "1234",
      status: "CONNECTED",
    });

    expect(connectionUpdate).toHaveBeenNthCalledWith(1, {
      where: { id: "conn-duplicate" },
      data: { status: "ERROR", lastSyncError: "DUPLICATE_CONNECTION" },
    });
    expect(connectionUpdate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: { id: "conn-owner" } }),
    );
  });
});

describe("status changes", () => {
  it("marks a safe error code", async () => {
    await markConnectionStatus({
      connectionId: "conn-1",
      status: "REAUTH_REQUIRED",
      lastSyncError: "CONSENT_EXPIRED",
    });

    expect(connectionUpdate).toHaveBeenCalledWith({
      where: { id: "conn-1" },
      data: { status: "REAUTH_REQUIRED", lastSyncError: "CONSENT_EXPIRED" },
    });
  });

  it("disconnect deletes the identity and keeps the connection row", async () => {
    await markConnectionDisconnected("conn-1");

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(identityDeleteMany).toHaveBeenCalledWith({
      where: { connectionId: "conn-1" },
    });
    expect(connectionUpdate).toHaveBeenCalledWith({
      where: { id: "conn-1" },
      data: { status: "DISCONNECTED", lastSyncError: null },
    });
  });
});

describe("account links", () => {
  it("lists the workspace connections with their links and no identity", async () => {
    connectionFindMany.mockResolvedValue([
      {
        ...connectionRow({ externalConnectionId: "1234", status: "CONNECTED" }),
        accountLinks: [
          {
            id: "link-1",
            connectionId: "conn-1",
            accountId: "acc-1",
            externalAccountId: "9001",
            maskedIban: "•••• 3000",
            currency: "EUR",
            account: {
              name: "Compte courant",
              currency: "EUR",
              archivedAt: null,
            },
          },
        ],
      },
    ]);

    const result = await listBankConnectionsWithLinks("ws-1");

    expect(connectionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1" } }),
    );
    expect(result[0].links).toEqual([
      {
        id: "link-1",
        connectionId: "conn-1",
        accountId: "acc-1",
        externalAccountId: "9001",
        maskedIban: "•••• 3000",
        currency: "EUR",
        accountName: "Compte courant",
        accountCurrency: "EUR",
        accountArchived: false,
      },
    ]);
    // The secret is not part of the connection page read.
    expect(JSON.stringify(result)).not.toContain("fictitious-password");
  });

  it("finds an internal account with the workspace scope", async () => {
    accountFindFirst.mockResolvedValue({
      id: "acc-1",
      name: "Compte courant",
      currency: "EUR",
      archivedAt: null,
    });

    const account = await findAccountForLink("ws-1", "acc-1");

    expect(accountFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "acc-1", workspaceId: "ws-1" },
      }),
    );
    expect(account?.currency).toBe("EUR");
  });

  it("creates a link with the masked identifier and the server-side currency", async () => {
    await createBankAccountLink({
      connectionId: "conn-1",
      accountId: "acc-1",
      externalAccountId: "9001",
      maskedIban: "•••• 3000",
      currency: "EUR",
    });

    expect(linkCreate).toHaveBeenCalledWith({
      data: {
        connectionId: "conn-1",
        accountId: "acc-1",
        externalAccountId: "9001",
        maskedIban: "•••• 3000",
        currency: "EUR",
      },
      select: { id: true },
    });
  });

  it("creates a new internal account and its link in one transaction", async () => {
    const result = await createAccountWithLink({
      workspaceId: "ws-1",
      name: "Compte courant",
      type: "CHECKING",
      currency: "EUR",
      connectionId: "conn-1",
      externalAccountId: "9001",
      maskedIban: "•••• 3000",
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(accountCreate).toHaveBeenCalledWith({
      data: {
        workspaceId: "ws-1",
        name: "Compte courant",
        type: "CHECKING",
        currency: "EUR",
      },
      select: { id: true },
    });
    expect(linkCreate).toHaveBeenCalledWith({
      data: {
        connectionId: "conn-1",
        accountId: "acc-1",
        externalAccountId: "9001",
        maskedIban: "•••• 3000",
        currency: "EUR",
      },
      select: { id: true },
    });
    expect(result).toEqual({ accountId: "acc-1", linkId: "link-1" });
  });

  it("looks a link up through its connection's workspace", async () => {
    linkFindFirst.mockResolvedValue({
      id: "link-1",
      connectionId: "conn-1",
      accountId: "acc-1",
    });

    const link = await findLinkForWorkspace("ws-1", "link-1");

    expect(linkFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "link-1", connection: { workspaceId: "ws-1" } },
      }),
    );
    expect(link?.accountId).toBe("acc-1");
  });

  it("unmaps by deleting the link only", async () => {
    await deleteBankAccountLink("link-1");

    expect(linkDelete).toHaveBeenCalledWith({ where: { id: "link-1" } });
    expect(accountCreate).not.toHaveBeenCalled();
    expect(connectionUpdate).not.toHaveBeenCalled();
  });
});

describe("bank sync persistence", () => {
  const counters = {
    fetched: 3,
    created: 1,
    skippedDuplicates: 1,
    skippedPending: 1,
    skippedIgnored: 0,
    rejected: 0,
    failed: 0,
    changed: 0,
    duplicateScanTruncated: false,
  };

  const now = new Date("2026-11-30T10:00:00Z");

  function claimRow(overrides: Record<string, unknown> = {}) {
    return {
      status: "CONNECTED",
      syncStartedAt: null,
      lastAttemptAt: null,
      syncAttemptDate: null,
      syncAttemptsCount: 0,
      ...overrides,
    };
  }

  it("claims a run atomically and records the daily attempt", async () => {
    connectionFindUnique.mockResolvedValue(claimRow());

    await expect(claimBankSync("conn-1", now)).resolves.toEqual({
      status: "CLAIMED",
    });

    expect(connectionUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "conn-1",
        status: "CONNECTED",
        OR: [
          { syncStartedAt: null },
          { syncStartedAt: { lt: new Date("2026-11-30T09:50:00Z") } },
        ],
      },
      data: {
        syncStartedAt: now,
        lastAttemptAt: now,
        syncAttemptDate: new Date("2026-11-30T00:00:00Z"),
        syncAttemptsCount: 1,
      },
    });
  });

  it("reports a live run without starting another", async () => {
    connectionFindUnique.mockResolvedValue(
      claimRow({ syncStartedAt: new Date("2026-11-30T09:59:00Z") }),
    );

    await expect(claimBankSync("conn-1", now)).resolves.toEqual({
      status: "RUNNING",
    });
    expect(connectionUpdateMany).not.toHaveBeenCalled();
  });

  it("takes over a stale run and keeps counting the day evenly", async () => {
    connectionFindUnique.mockResolvedValue(
      claimRow({
        syncStartedAt: new Date("2026-11-30T09:40:00Z"),
        syncAttemptDate: new Date("2026-11-30T00:00:00Z"),
        syncAttemptsCount: 2,
      }),
    );

    await expect(claimBankSync("conn-1", now)).resolves.toEqual({
      status: "CLAIMED",
    });

    const [call] = connectionUpdateMany.mock.calls[0] as [
      { data: { syncAttemptsCount: number } },
    ];
    expect(call.data.syncAttemptsCount).toBe(3);
  });

  it("refuses a manual refresh inside the cooldown", async () => {
    connectionFindUnique.mockResolvedValue(
      claimRow({ lastAttemptAt: new Date("2026-11-30T09:59:30Z") }),
    );

    await expect(
      claimBankSync("conn-1", now, { cooldownMs: 60_000 }),
    ).resolves.toEqual({ status: "COOLDOWN" });
    expect(connectionUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a fifth provider update on the same UTC day", async () => {
    connectionFindUnique.mockResolvedValue(
      claimRow({
        syncAttemptDate: new Date("2026-11-30T00:00:00Z"),
        syncAttemptsCount: 4,
      }),
    );

    await expect(claimBankSync("conn-1", now)).resolves.toEqual({
      status: "DAILY_LIMIT",
    });
    expect(connectionUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a lost update and reports the run as running", async () => {
    connectionFindUnique.mockResolvedValue(claimRow());
    connectionUpdateMany.mockResolvedValue({ count: 0 });

    await expect(claimBankSync("conn-1", now)).resolves.toEqual({
      status: "RUNNING",
    });
  });

  it("refuses a connection that is no longer connected", async () => {
    connectionFindUnique.mockResolvedValue(claimRow({ status: "ERROR" }));

    await expect(claimBankSync("conn-1", now)).resolves.toEqual({
      status: "NOT_CONNECTED",
    });
  });

  it("lists only connections not attempted today for the scheduled pass", async () => {
    connectionFindMany.mockResolvedValue([{ id: "conn-1", workspaceId: "ws-1" }]);

    await expect(listConnectionsForScheduledSync(now, 10)).resolves.toEqual([
      { id: "conn-1", workspaceId: "ws-1" },
    ]);
    expect(connectionFindMany).toHaveBeenCalledWith({
      where: {
        status: "CONNECTED",
        OR: [
          { syncAttemptDate: null },
          { syncAttemptDate: { lt: new Date("2026-11-30T00:00:00Z") } },
        ],
      },
      select: { id: true, workspaceId: true },
      orderBy: { createdAt: "asc" },
      take: 10,
    });
  });

  it("finds a connection's workspace for the job", async () => {
    connectionFindUnique.mockResolvedValue({
      id: "conn-1",
      workspaceId: "ws-1",
    });

    await expect(findConnectionWorkspace("conn-1")).resolves.toEqual({
      id: "conn-1",
      workspaceId: "ws-1",
    });
  });

  it("finishes a run with its counters and clears the guard", async () => {
    const lastSyncedAt = new Date("2026-11-30T10:00:00Z");

    await finishBankSync({
      connectionId: "conn-1",
      lastSyncedAt,
      lastSyncError: null,
      counters,
    });

    expect(connectionUpdate).toHaveBeenCalledWith({
      where: { id: "conn-1" },
      data: {
        syncStartedAt: null,
        lastSyncError: null,
        lastRunCounters: counters,
        lastSyncedAt,
      },
    });
  });

  it("releases the guard without requiring a row", async () => {
    await releaseBankSync("conn-1");

    expect(connectionUpdateMany).toHaveBeenCalledWith({
      where: { id: "conn-1" },
      data: { syncStartedAt: null },
    });
  });

  it("lists the mapped accounts with their internal state", async () => {
    linkFindMany.mockResolvedValue([
      {
        id: "link-1",
        accountId: "acc-1",
        externalAccountId: "9001",
        maskedIban: "•••• 3000",
        currency: "EUR",
        account: { name: "Compte courant", currency: "EUR", archivedAt: null },
      },
    ]);

    await expect(listBankLinksForSync("conn-1")).resolves.toEqual([
      {
        id: "link-1",
        accountId: "acc-1",
        externalAccountId: "9001",
        maskedIban: "•••• 3000",
        currency: "EUR",
        accountName: "Compte courant",
        accountCurrency: "EUR",
        accountArchivedAt: null,
      },
    ]);
  });

  it("reads tombstones as a set", async () => {
    ignoredFindMany.mockResolvedValue([{ externalRef: "finapi:9001:42" }]);

    await expect(
      listIgnoredRefs("ws-1", ["finapi:9001:42", "finapi:9001:43"]),
    ).resolves.toEqual(new Set(["finapi:9001:42"]));
    expect(ignoredFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", externalRef: { in: ["finapi:9001:42", "finapi:9001:43"] } },
      select: { externalRef: true },
    });
  });

  it("maps existing imported rows for the discrepancy check", async () => {
    transactionFindMany.mockResolvedValue([
      {
        externalRef: "finapi:9001:42",
        label: "Marchand — Courses",
        amount: "-12.50",
        operationDate: new Date("2026-11-20T00:00:00Z"),
      },
      { externalRef: null, label: "Manuel", amount: "5.00", operationDate: new Date() },
    ]);

    await expect(
      listTransactionsByExternalRef("acc-1", ["finapi:9001:42"]),
    ).resolves.toEqual([
      {
        externalRef: "finapi:9001:42",
        label: "Marchand — Courses",
        amount: "-12.50",
        operationDate: new Date("2026-11-20T00:00:00Z"),
      },
    ]);
  });

  it("reads duplicate candidates for the date window", async () => {
    transactionFindMany.mockResolvedValue([
      {
        label: "Marchand — Courses",
        amount: "-12.50",
        operationDate: new Date("2026-11-20T00:00:00Z"),
      },
    ]);

    await expect(
      listDuplicateCandidates(
        "acc-1",
        new Date("2026-11-01T00:00:00Z"),
        new Date("2026-11-30T00:00:00Z"),
      ),
    ).resolves.toEqual({
      candidates: [
        {
          label: "Marchand — Courses",
          amount: "-12.50",
          operationDate: new Date("2026-11-20T00:00:00Z"),
        },
      ],
      truncated: false,
    });
  });

  it("inserts imported rows with skipDuplicates", async () => {
    transactionCreateMany.mockResolvedValue({ count: 1 });

    const rows = [
      {
        workspaceId: "ws-1",
        userId: "user-1",
        scope: "PRIVATE" as const,
        accountId: "acc-1",
        type: "EXPENSE" as const,
        label: "Marchand — Courses",
        amount: "-12.50",
        currency: "EUR",
        operationDate: new Date("2026-11-20T00:00:00Z"),
        externalRef: "finapi:9001:42",
      },
    ];

    await expect(createImportedTransactions(rows)).resolves.toBe(1);
    expect(transactionCreateMany).toHaveBeenCalledWith({
      data: rows,
      skipDuplicates: true,
    });
  });
});
