import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "@/lib/crypto";

/**
 * Repository tests: what matters is the data handed to Prisma and the fact that
 * credentials never leave encrypted. The database is mocked.
 */
const connectionCreate = vi.fn();
const connectionFindFirst = vi.fn();
const connectionFindMany = vi.fn();
const connectionUpdate = vi.fn();
const identityDeleteMany = vi.fn();
const stateCreate = vi.fn();
const stateFindFirst = vi.fn();
const stateUpdateMany = vi.fn();
const stateFindUnique = vi.fn();
const accountFindFirst = vi.fn();
const accountCreate = vi.fn();
const linkCreate = vi.fn();
const linkFindFirst = vi.fn();
const linkDelete = vi.fn();
const transaction = vi.fn(async (argument: unknown) =>
  typeof argument === "function"
    ? (argument as (tx: unknown) => Promise<unknown>)(prisma)
    : Promise.all(argument as unknown[]),
);

const prisma = {
  bankConnection: {
    create: (...args: unknown[]) => connectionCreate(...args),
    findFirst: (...args: unknown[]) => connectionFindFirst(...args),
    findMany: (...args: unknown[]) => connectionFindMany(...args),
    update: (...args: unknown[]) => connectionUpdate(...args),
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
    delete: (...args: unknown[]) => linkDelete(...args),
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
  createAccountWithLink,
  createAuthorizationState,
  createBankAccountLink,
  createPendingConnection,
  deleteBankAccountLink,
  finaliseConnection,
  findAccountForLink,
  findConnectionForWorkspace,
  findLinkForWorkspace,
  findStateForCallback,
  listBankConnectionsWithLinks,
  markConnectionDisconnected,
  markConnectionStatus,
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
  linkDelete.mockReset().mockResolvedValue({ id: "link-1" });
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
