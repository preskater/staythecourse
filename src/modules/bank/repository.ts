import { decodeEncryptionKey, decryptSecret, encryptSecret } from "@/lib/crypto";
import { getPrisma } from "@/lib/db";
import { getServerEnv } from "@/lib/env";
import { parseDateOnly, toDateOnlyString } from "@/lib/dates";
import type { AccountType } from "@/modules/budget/domain";
import { IMPORT_SCAN_LIMIT } from "@/modules/budget/import";
import type { RecordScope } from "@/modules/identity/scope";
import {
  BANK_MAX_UPDATES_PER_DAY,
  BANK_SCHEDULED_CONNECTION_LIMIT,
  BANK_SYNC_TAKEOVER_MINUTES,
  type BankAuthorizationAction,
  type BankConnectionStatus,
  type BankSyncCounters,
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
  lastAttemptAt: Date | null;
  lastRunCounters: BankSyncCounters | null;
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

export type BankAccountLinkRecord = {
  id: string;
  connectionId: string;
  accountId: string;
  externalAccountId: string;
  maskedIban: string;
  currency: string;
  accountName: string;
  accountCurrency: string;
  accountArchived: boolean;
};

export type BankConnectionListItem = BankConnectionRecord & {
  links: BankAccountLinkRecord[];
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
  lastAttemptAt: Date | null;
  lastRunCounters: unknown;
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
  lastAttemptAt: true,
  lastRunCounters: true,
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
    lastAttemptAt: row.lastAttemptAt,
    lastRunCounters: (row.lastRunCounters as BankSyncCounters | null) ?? null,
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

/** The connection page: connections with their mapped accounts, no identity. */
export async function listBankConnectionsWithLinks(
  workspaceId: string,
): Promise<BankConnectionListItem[]> {
  const rows = await getPrisma().bankConnection.findMany({
    where: { workspaceId },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      workspaceId: true,
      externalConnectionId: true,
      bankName: true,
      status: true,
      authorisationExpiresAt: true,
      lastSyncedAt: true,
      lastSyncError: true,
      lastAttemptAt: true,
      lastRunCounters: true,
      accountLinks: {
        select: {
          id: true,
          connectionId: true,
          accountId: true,
          externalAccountId: true,
          maskedIban: true,
          currency: true,
          account: {
            select: { name: true, currency: true, archivedAt: true },
          },
        },
      },
    },
  });

  return rows.map(({ accountLinks, ...connection }) => ({
    ...toConnection({ ...connection, identity: null } as ConnectionRow),
    links: accountLinks.map((link) => ({
      id: link.id,
      connectionId: link.connectionId,
      accountId: link.accountId,
      externalAccountId: link.externalAccountId,
      maskedIban: link.maskedIban,
      currency: link.currency,
      accountName: link.account.name,
      accountCurrency: link.account.currency,
      accountArchived: link.account.archivedAt !== null,
    })),
  }));
}

/** Internal account candidate for a mapping, workspace-scoped. */
export async function findAccountForLink(
  workspaceId: string,
  accountId: string,
): Promise<{
  id: string;
  name: string;
  currency: string;
  archivedAt: Date | null;
} | null> {
  const row = await getPrisma().account.findFirst({
    where: { id: accountId, workspaceId },
    select: { id: true, name: true, currency: true, archivedAt: true },
  });

  return row ?? null;
}

export async function createBankAccountLink(input: {
  connectionId: string;
  accountId: string;
  externalAccountId: string;
  maskedIban: string;
  currency: string;
}): Promise<{ id: string }> {
  return getPrisma().bankAccountLink.create({
    data: input,
    select: { id: true },
  });
}

/** Creates the internal account and its bank link in one transaction. */
export async function createAccountWithLink(input: {
  workspaceId: string;
  name: string;
  type: AccountType;
  currency: string;
  connectionId: string;
  externalAccountId: string;
  maskedIban: string;
}): Promise<{ accountId: string; linkId: string }> {
  return getPrisma().$transaction(async (tx) => {
    const account = await tx.account.create({
      data: {
        workspaceId: input.workspaceId,
        name: input.name,
        type: input.type,
        currency: input.currency,
      },
      select: { id: true },
    });

    const link = await tx.bankAccountLink.create({
      data: {
        connectionId: input.connectionId,
        accountId: account.id,
        externalAccountId: input.externalAccountId,
        maskedIban: input.maskedIban,
        currency: input.currency,
      },
      select: { id: true },
    });

    return { accountId: account.id, linkId: link.id };
  });
}

/** A link only when its connection belongs to the workspace. */
export async function findLinkForWorkspace(
  workspaceId: string,
  linkId: string,
): Promise<{ id: string; connectionId: string; accountId: string } | null> {
  const row = await getPrisma().bankAccountLink.findFirst({
    where: { id: linkId, connection: { workspaceId } },
    select: { id: true, connectionId: true, accountId: true },
  });

  return row ?? null;
}

/** Unmapping removes the link only; imported transactions stay on the account. */
export async function deleteBankAccountLink(linkId: string): Promise<void> {
  await getPrisma().bankAccountLink.delete({ where: { id: linkId } });
}

/* M20-04: synchronisation support. */

export type BankSyncLink = {
  id: string;
  accountId: string;
  externalAccountId: string;
  maskedIban: string;
  currency: string;
  accountName: string;
  accountCurrency: string;
  accountArchivedAt: Date | null;
  /** Owner and scope of the mapped account: an imported row mirrors them (M8-02). */
  accountUserId: string | null;
  accountScope: RecordScope;
};

export type ExistingImportedTransaction = {
  externalRef: string;
  label: string;
  amount: string;
  operationDate: Date;
};

export type DuplicateCandidate = {
  label: string;
  amount: string;
  operationDate: Date;
};

export type ImportedTransactionInput = {
  workspaceId: string;
  userId: string | null;
  scope: RecordScope;
  accountId: string;
  type: "INCOME" | "EXPENSE";
  label: string;
  amount: string;
  currency: string;
  operationDate: Date;
  externalRef: string;
};

export async function listBankLinksForSync(
  connectionId: string,
): Promise<BankSyncLink[]> {
  const rows = await getPrisma().bankAccountLink.findMany({
    where: { connectionId },
    select: {
      id: true,
      accountId: true,
      externalAccountId: true,
      maskedIban: true,
      currency: true,
      account: {
        select: { name: true, currency: true, archivedAt: true, userId: true, scope: true },
      },
    },
  });

  return rows.map((row) => ({
    id: row.id,
    accountId: row.accountId,
    externalAccountId: row.externalAccountId,
    maskedIban: row.maskedIban,
    currency: row.currency,
    accountName: row.account.name,
    accountCurrency: row.account.currency,
    accountArchivedAt: row.account.archivedAt,
    accountUserId: row.account.userId,
    accountScope: row.account.scope,
  }));
}

export type BankSyncClaim =
  | { status: "CLAIMED" }
  | { status: "RUNNING" }
  | { status: "DAILY_LIMIT" }
  | { status: "COOLDOWN" }
  | { status: "NOT_CONNECTED" };

/**
 * Atomic per-connection run claim (M20-05).
 *
 * - a live concurrent run makes the second attempt skip;
 * - a crashed run older than the takeover window can be replaced;
 * - a manual refresh within `cooldownMs` is refused;
 * - at most four provider updates per UTC calendar day are allowed.
 */
export async function claimBankSync(
  connectionId: string,
  now: Date = new Date(),
  options: { cooldownMs?: number } = {},
): Promise<BankSyncClaim> {
  const staleBefore = new Date(
    now.getTime() - BANK_SYNC_TAKEOVER_MINUTES * 60_000,
  );
  const todayString = toDateOnlyString(now);
  const today = parseDateOnly(todayString);

  return getPrisma().$transaction(async (tx) => {
    const row = await tx.bankConnection.findUnique({
      where: { id: connectionId },
      select: {
        status: true,
        syncStartedAt: true,
        lastAttemptAt: true,
        syncAttemptDate: true,
        syncAttemptsCount: true,
      },
    });

    if (!row || row.status !== "CONNECTED") {
      return { status: "NOT_CONNECTED" };
    }

    if (row.syncStartedAt !== null && row.syncStartedAt >= staleBefore) {
      return { status: "RUNNING" };
    }

    if (
      options.cooldownMs !== undefined &&
      row.lastAttemptAt !== null &&
      now.getTime() - row.lastAttemptAt.getTime() < options.cooldownMs
    ) {
      return { status: "COOLDOWN" };
    }

    const sameDay =
      row.syncAttemptDate !== null &&
      toDateOnlyString(row.syncAttemptDate) === todayString;
    const attempts = sameDay ? row.syncAttemptsCount : 0;

    if (attempts >= BANK_MAX_UPDATES_PER_DAY) {
      return { status: "DAILY_LIMIT" };
    }

    const claimed = await tx.bankConnection.updateMany({
      where: {
        id: connectionId,
        status: "CONNECTED",
        OR: [
          { syncStartedAt: null },
          { syncStartedAt: { lt: staleBefore } },
        ],
      },
      data: {
        syncStartedAt: now,
        lastAttemptAt: now,
        syncAttemptDate: today,
        syncAttemptsCount: attempts + 1,
      },
    });

    return { status: claimed.count === 1 ? "CLAIMED" : "RUNNING" };
  });
}

/** The job needs the workspace scope without a browser session. */
export async function findConnectionWorkspace(
  connectionId: string,
): Promise<{ id: string; workspaceId: string } | null> {
  const row = await getPrisma().bankConnection.findUnique({
    where: { id: connectionId },
    select: { id: true, workspaceId: true },
  });

  return row ?? null;
}

/**
 * Connections eligible for the daily scheduled pass: connected, and not already
 * attempted today (UTC). A manual run today also skips the scheduled run.
 */
export async function listConnectionsForScheduledSync(
  now: Date = new Date(),
  limit: number = BANK_SCHEDULED_CONNECTION_LIMIT,
): Promise<{ id: string; workspaceId: string }[]> {
  const today = parseDateOnly(toDateOnlyString(now));

  return getPrisma().bankConnection.findMany({
    where: {
      status: "CONNECTED",
      OR: [
        { syncAttemptDate: null },
        { syncAttemptDate: { lt: today } },
      ],
    },
    select: { id: true, workspaceId: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
}

export async function releaseBankSync(connectionId: string): Promise<void> {
  await getPrisma().bankConnection.updateMany({
    where: { id: connectionId },
    data: { syncStartedAt: null },
  });
}

export async function finishBankSync(input: {
  connectionId: string;
  lastSyncedAt?: Date;
  lastSyncError: string | null;
  counters: BankSyncCounters;
}): Promise<void> {
  await getPrisma().bankConnection.update({
    where: { id: input.connectionId },
    data: {
      syncStartedAt: null,
      lastSyncError: input.lastSyncError,
      lastRunCounters: input.counters,
      ...(input.lastSyncedAt === undefined
        ? {}
        : { lastSyncedAt: input.lastSyncedAt }),
    },
  });
}

export async function listIgnoredRefs(
  workspaceId: string,
  externalRefs: string[],
): Promise<Set<string>> {
  if (externalRefs.length === 0) {
    return new Set();
  }

  const rows = await getPrisma().bankIgnoredTransaction.findMany({
    where: { workspaceId, externalRef: { in: externalRefs } },
    select: { externalRef: true },
  });

  return new Set(rows.map((row) => row.externalRef));
}

export async function listTransactionsByExternalRef(
  accountId: string,
  externalRefs: string[],
): Promise<ExistingImportedTransaction[]> {
  if (externalRefs.length === 0) {
    return [];
  }

  const rows = await getPrisma().transaction.findMany({
    where: { accountId, externalRef: { in: externalRefs } },
    select: {
      externalRef: true,
      label: true,
      amount: true,
      operationDate: true,
    },
  });

  return rows.flatMap((row) =>
    row.externalRef === null
      ? []
      : [
          {
            externalRef: row.externalRef,
            label: row.label,
            amount: row.amount.toString(),
            operationDate: row.operationDate,
          },
        ],
  );
}

/** Existing rows in the window, for the date + normalised label + amount identity. */
export async function listDuplicateCandidates(
  accountId: string,
  fromDate: Date,
  toDate: Date,
): Promise<{ candidates: DuplicateCandidate[]; truncated: boolean }> {
  const rows = await getPrisma().transaction.findMany({
    where: {
      accountId,
      operationDate: { gte: fromDate, lte: toDate },
    },
    select: { label: true, amount: true, operationDate: true },
    take: IMPORT_SCAN_LIMIT + 1,
  });

  return {
    candidates: rows.slice(0, IMPORT_SCAN_LIMIT).map((row) => ({
      label: row.label,
      amount: row.amount.toString(),
      operationDate: row.operationDate,
    })),
    truncated: rows.length > IMPORT_SCAN_LIMIT,
  };
}

/** Insert-only: existing rows are never updated, local edits are never overwritten. */
export async function createImportedTransactions(
  rows: ImportedTransactionInput[],
): Promise<number> {
  if (rows.length === 0) {
    return 0;
  }

  const result = await getPrisma().transaction.createMany({
    data: rows,
    skipDuplicates: true,
  });

  return result.count;
}

/* -------------------------------------------------------------------------- */
/* Deletion impact and record deletion (M18-05)                               */
/* -------------------------------------------------------------------------- */

export type BankDeletionImpact = {
  connection: {
    id: string;
    bankName: string;
    status: BankConnectionStatus;
    hasIdentity: boolean;
    lastSyncedAt: Date | null;
  };
  deleted: {
    connection: number;
    accountLinks: number;
    authorizationStates: number;
    identity: number;
  };
  kept: {
    linkedAccounts: number;
    importedTransactions: number;
  };
  willRevokeAtProvider: boolean;
};

/** Counts what deleting one bank connection removes and keeps (no credential read). */
export async function getBankDeletionImpact(
  workspaceId: string,
  connectionId: string,
): Promise<BankDeletionImpact | null> {
  const prisma = getPrisma();
  const row = await prisma.bankConnection.findFirst({
    where: { id: connectionId, workspaceId },
    select: {
      id: true,
      bankName: true,
      status: true,
      externalConnectionId: true,
      lastSyncedAt: true,
      identity: { select: { connectionId: true } },
      accountLinks: { select: { accountId: true } },
      _count: { select: { states: true, accountLinks: true } },
    },
  });

  if (!row) return null;

  const accountIds = [...new Set(row.accountLinks.map((link) => link.accountId))];
  const importedTransactions = accountIds.length
    ? await prisma.transaction.count({
        where: {
          workspaceId,
          accountId: { in: accountIds },
          externalRef: { startsWith: "finapi:" },
        },
      })
    : 0;

  const hasIdentity = row.identity !== null;
  return {
    connection: {
      id: row.id,
      bankName: row.bankName,
      status: row.status as BankConnectionStatus,
      hasIdentity,
      lastSyncedAt: row.lastSyncedAt,
    },
    deleted: {
      connection: 1,
      accountLinks: row._count.accountLinks,
      authorizationStates: row._count.states,
      identity: hasIdentity ? 1 : 0,
    },
    kept: {
      linkedAccounts: accountIds.length,
      importedTransactions,
    },
    willRevokeAtProvider:
      row.status !== "DISCONNECTED" && hasIdentity && row.externalConnectionId !== null,
  };
}

/**
 * Deletes one bank connection row, cascading its identity, authorization states and
 * account links. Imported transactions stay on their internal accounts.
 */
export async function deleteBankConnectionRecord(input: {
  workspaceId: string;
  connectionId: string;
}): Promise<boolean> {
  const { count } = await getPrisma().bankConnection.deleteMany({
    where: { id: input.connectionId, workspaceId: input.workspaceId },
  });
  return count === 1;
}
