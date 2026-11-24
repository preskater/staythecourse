import { decodeEncryptionKey, decryptSecret, encryptSecret } from "@/lib/crypto";
import { getPrisma } from "@/lib/db";
import { getServerEnv } from "@/lib/env";
import type {
  BankAuthorizationAction,
  BankConnectionStatus,
} from "./domain";

/**
 * Persistence for bank connections (M20-02).
 *
 * The two finAPI user credentials live encrypted (AES-256-GCM, key from
 * INTEGRATION_ENCRYPTION_KEY) and are decrypted only here, for a server-side call.
 * Every read is workspace-scoped; no function accepts a connection id without it.
 */

export type BankIdentityCredentials = {
  username: string;
  password: string;
};

export type BankConnectionRecord = {
  id: string;
  workspaceId: string;
  externalConnectionId: string | null;
  bankName: string;
  status: BankConnectionStatus;
  authorisationExpiresAt: Date | null;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
};

export type BankConnectionWithIdentity = BankConnectionRecord & {
  identity: BankIdentityCredentials | null;
};

export type BankAuthorizationStateRecord = {
  id: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
  connectionId: string;
  action: BankAuthorizationAction;
  webFormId: string;
  expiresAt: Date;
  usedAt: Date | null;
  connection: BankConnectionWithIdentity;
};

type ConnectionRow = {
  id: string;
  workspaceId: string;
  externalConnectionId: string | null;
  bankName: string;
  status: string;
  authorisationExpiresAt: Date | null;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
  identity: { usernameCiphertext: string; passwordCiphertext: string } | null;
};

const connectionSelect = {
  id: true,
  workspaceId: true,
  externalConnectionId: true,
  bankName: true,
  status: true,
  authorisationExpiresAt: true,
  lastSyncedAt: true,
  lastSyncError: true,
  identity: {
    select: { usernameCiphertext: true, passwordCiphertext: true },
  },
} as const;

function encryptionKey(): Buffer {
  return decodeEncryptionKey(getServerEnv().INTEGRATION_ENCRYPTION_KEY);
}

function toConnection(row: ConnectionRow): BankConnectionWithIdentity {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    externalConnectionId: row.externalConnectionId,
    bankName: row.bankName,
    status: row.status as BankConnectionStatus,
    authorisationExpiresAt: row.authorisationExpiresAt,
    lastSyncedAt: row.lastSyncedAt,
    lastSyncError: row.lastSyncError,
    identity: decryptIdentity(row.identity),
  };
}

/**
 * A key rotation or a tampered payload must mark the identity unreadable, not crash
 * the flow: the connection then needs reauthorisation.
 */
function decryptIdentity(
  identity: ConnectionRow["identity"],
): BankIdentityCredentials | null {
  if (!identity) {
    return null;
  }

  try {
    const key = encryptionKey();
    return {
      username: decryptSecret(identity.usernameCiphertext, key),
      password: decryptSecret(identity.passwordCiphertext, key),
    };
  } catch {
    return null;
  }
}

/** Creates the local PENDING connection and its finAPI user identity. */
export async function createPendingConnection(input: {
  workspaceId: string;
  bankName: string;
  username: string;
  password: string;
  authorisationExpiresAt?: Date | null;
}): Promise<{ id: string }> {
  const key = encryptionKey();

  const row = await getPrisma().bankConnection.create({
    data: {
      workspaceId: input.workspaceId,
      bankName: input.bankName,
      status: "PENDING",
      authorisationExpiresAt: input.authorisationExpiresAt ?? null,
      identity: {
        create: {
          usernameCiphertext: encryptSecret(input.username, key),
          passwordCiphertext: encryptSecret(input.password, key),
        },
      },
    },
    select: { id: true },
  });

  return { id: row.id };
}

export async function createAuthorizationState(input: {
  id: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
  connectionId: string;
  action: BankAuthorizationAction;
  webFormId: string;
  expiresAt: Date;
}): Promise<void> {
  await getPrisma().bankAuthorizationState.create({ data: input });
}

/** Server callback lookup: expired states are invisible, so a late callback does nothing. */
export async function findStateForCallback(
  id: string,
): Promise<BankAuthorizationStateRecord | null> {
  const row = await getPrisma().bankAuthorizationState.findFirst({
    where: { id, expiresAt: { gt: new Date() } },
    select: stateSelect(),
  });

  return row ? toState(row) : null;
}

/**
 * Browser return: atomically consumes the state if it still belongs to this session,
 * user and workspace. Two concurrent returns produce exactly one success.
 */
export async function claimAuthorizationState(input: {
  id: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
}): Promise<BankAuthorizationStateRecord | null> {
  const now = new Date();

  const claimed = await getPrisma().bankAuthorizationState.updateMany({
    where: {
      id: input.id,
      workspaceId: input.workspaceId,
      userId: input.userId,
      sessionId: input.sessionId,
      usedAt: null,
      expiresAt: { gt: now },
    },
    data: { usedAt: now },
  });

  if (claimed.count !== 1) {
    return null;
  }

  const row = await getPrisma().bankAuthorizationState.findUnique({
    where: { id: input.id },
    select: stateSelect(),
  });

  return row ? toState(row) : null;
}

export async function findConnectionForWorkspace(
  workspaceId: string,
  connectionId: string,
): Promise<BankConnectionWithIdentity | null> {
  const row = await getPrisma().bankConnection.findFirst({
    where: { id: connectionId, workspaceId },
    select: connectionSelect,
  });

  return row ? toConnection(row as ConnectionRow) : null;
}

/**
 * Attaches the external identifier and final status once finAPI has answered.
 *
 * If another row of the same workspace already owns that external connection (the
 * owner started the flow twice), the existing row wins: the losing pending row is
 * marked as a duplicate instead of overwriting the first one, and no row is deleted.
 */
export async function finaliseConnection(input: {
  connectionId: string;
  workspaceId: string;
  externalConnectionId: string;
  bankName?: string | null;
  status: BankConnectionStatus;
  authorisationExpiresAt?: Date | null;
  lastSyncError?: string | null;
}): Promise<void> {
  const prisma = getPrisma();

  const owner = await prisma.bankConnection.findFirst({
    where: {
      workspaceId: input.workspaceId,
      externalConnectionId: input.externalConnectionId,
      NOT: { id: input.connectionId },
    },
    select: { id: true },
  });

  const data = {
    status: input.status,
    ...(input.bankName ? { bankName: input.bankName } : {}),
    ...(input.authorisationExpiresAt === undefined
      ? {}
      : { authorisationExpiresAt: input.authorisationExpiresAt }),
    lastSyncError: input.lastSyncError ?? null,
  };

  if (owner) {
    await prisma.bankConnection.update({
      where: { id: input.connectionId },
      data: { status: "ERROR", lastSyncError: "DUPLICATE_CONNECTION" },
    });
    await prisma.bankConnection.update({ where: { id: owner.id }, data });
    return;
  }

  await prisma.bankConnection.update({
    where: { id: input.connectionId },
    data: { externalConnectionId: input.externalConnectionId, ...data },
  });
}

export async function markConnectionStatus(input: {
  connectionId: string;
  status: BankConnectionStatus;
  lastSyncError?: string | null;
}): Promise<void> {
  await getPrisma().bankConnection.update({
    where: { id: input.connectionId },
    data: {
      status: input.status,
      ...(input.lastSyncError === undefined ? {} : { lastSyncError: input.lastSyncError }),
    },
  });
}

/** Disconnect: forget the credentials and stop future synchronisations. */
export async function markConnectionDisconnected(
  connectionId: string,
): Promise<void> {
  const prisma = getPrisma();

  await prisma.$transaction([
    prisma.bankIdentity.deleteMany({ where: { connectionId } }),
    prisma.bankConnection.update({
      where: { id: connectionId },
      data: { status: "DISCONNECTED", lastSyncError: null },
    }),
  ]);
}

function stateSelect() {
  return {
    id: true,
    workspaceId: true,
    userId: true,
    sessionId: true,
    connectionId: true,
    action: true,
    webFormId: true,
    expiresAt: true,
    usedAt: true,
    connection: { select: connectionSelect },
  } as const;
}

type StateRow = {
  id: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
  connectionId: string;
  action: string;
  webFormId: string;
  expiresAt: Date;
  usedAt: Date | null;
  connection: ConnectionRow;
};

function toState(row: StateRow): BankAuthorizationStateRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    sessionId: row.sessionId,
    connectionId: row.connectionId,
    action: row.action as BankAuthorizationAction,
    webFormId: row.webFormId,
    expiresAt: row.expiresAt,
    usedAt: row.usedAt,
    connection: toConnection(row.connection),
  };
}
