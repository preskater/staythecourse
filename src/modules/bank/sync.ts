import Decimal from "decimal.js";
import { parseDateOnly, toDateOnlyString } from "@/lib/dates";
import {
  IMPORT_LABEL_MAX,
  IMPORT_REF_MAX,
  normaliseLabelForDuplicate,
} from "@/modules/budget/import";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  BANK_MANUAL_SYNC_COOLDOWN_SECONDS,
  type BankSyncCounters,
} from "./domain";
import { getFinApiConfig } from "./config";
import {
  createFinApiClient,
  FinApiError,
  type FinApiClient,
  type FinApiTransaction,
} from "./finapi-client";
import {
  claimBankSync,
  createImportedTransactions,
  findConnectionForWorkspace,
  finishBankSync,
  listBankLinksForSync,
  listDuplicateCandidates,
  listIgnoredRefs,
  listTransactionsByExternalRef,
  markConnectionStatus,
  releaseBankSync,
  type BankSyncLink,
  type ImportedTransactionInput,
} from "./repository";

/**
 * Idempotent bank transaction import (M20-04).
 *
 * Insert-only: an existing row is never updated, so a local category, note or
 * reconciliation survives every run. A transaction deleted locally is remembered in
 * `BankIgnoredTransaction` and never comes back. The duplicate identity is the CSV
 * import's: operation date + normalised label + amount; the external reference is the
 * primary key per account.
 *
 * The run is bounded per connection by an atomic claim. A second concurrent run gets
 * `SKIPPED_RUNNING`; a process that died leaves a claim that a later run can take over
 * after `BANK_SYNC_TAKEOVER_MINUTES`.
 */

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const BANK_REF_PREFIX = "finapi:";

export type BankSyncSkipReason =
  | "NOT_FOUND"
  | "NOT_CONNECTED"
  | "NO_MAPPING"
  | "SKIPPED_RUNNING"
  | "NOT_CONFIGURED"
  | "IDENTITY_UNREADABLE"
  | "REAUTH_REQUIRED"
  | "DAILY_LIMIT"
  | "REFRESH_COOLDOWN"
  | "MODULE_DISABLED"
  | "NOT_ENTITLED";

export type BankSyncResult =
  | {
      status: "SYNCHRONISED";
      counters: BankSyncCounters;
      lastSyncedAt: Date;
    }
  | { status: "PARTIAL"; counters: BankSyncCounters; code: string }
  | { status: "SKIPPED"; reason: BankSyncSkipReason }
  | { status: "FAILED"; counters: BankSyncCounters; code: string };

export type BankSyncDependencies = {
  /** Injected by tests; production uses the current instant. */
  now?: Date;
  /** Injected by tests: no real network call. */
  fetchImpl?: typeof fetch;
  /** Who triggered the run: a manual refresh or the daily job. */
  trigger?: "manual" | "scheduled";
  /** Signed-in owner for a manual run; `null` for the job. */
  actorId?: string | null;
};

type PreparedTransaction = {
  transaction: FinApiTransaction;
  externalRef: string;
  operationDate: Date;
  dateKey: string;
  amount: string;
  label: string;
  currency: string;
};

export function emptyBankSyncCounters(): BankSyncCounters {
  return {
    fetched: 0,
    created: 0,
    skippedDuplicates: 0,
    skippedPending: 0,
    skippedIgnored: 0,
    rejected: 0,
    failed: 0,
    changed: 0,
    duplicateScanTruncated: false,
  };
}

export function bankTransactionRef(
  externalAccountId: string,
  transactionId: string,
): string {
  return `${BANK_REF_PREFIX}${externalAccountId}:${transactionId}`;
}

function clientFor(fetchImpl?: typeof fetch): FinApiClient | null {
  try {
    const config = getFinApiConfig();

    if (!config) {
      return null;
    }

    return createFinApiClient({ config, fetchImpl });
  } catch (error) {
    console.error(
      `[bank] sync configuration invalid: ${error instanceof Error ? error.name : "unknown"}`,
    );
    return null;
  }
}

function errorCode(error: unknown): string {
  return error instanceof FinApiError ? error.code : "UNEXPECTED_ERROR";
}

function prepareTransaction(
  transaction: FinApiTransaction,
  link: BankSyncLink,
  counters: BankSyncCounters,
): PreparedTransaction | null {
  if (transaction.isAdjustingEntry) {
    counters.rejected += 1;
    return null;
  }

  const rawDate = transaction.bankBookingDate ?? transaction.valueDate;
  if (!rawDate) {
    counters.rejected += 1;
    return null;
  }

  let operationDate: Date;
  try {
    operationDate = parseDateOnly(rawDate);
  } catch {
    counters.rejected += 1;
    return null;
  }

  let amount: string;
  try {
    const value = new Decimal(transaction.amount);
    if (value.isZero() || !value.isFinite()) {
      counters.rejected += 1;
      return null;
    }
    amount = value.toFixed(2);
  } catch {
    counters.rejected += 1;
    return null;
  }

  const currency = (
    transaction.currency ?? link.accountCurrency
  ).toUpperCase();

  if (currency !== link.accountCurrency) {
    // A per-row mismatch: the transaction is not imported into a different currency.
    counters.rejected += 1;
    return null;
  }

  const label = buildLabel(transaction);
  if (label === "") {
    counters.rejected += 1;
    return null;
  }

  const externalRef = bankTransactionRef(
    link.externalAccountId,
    transaction.externalId,
  );

  if (externalRef.length > IMPORT_REF_MAX) {
    counters.rejected += 1;
    return null;
  }

  return {
    transaction,
    externalRef,
    operationDate,
    dateKey: toDateOnlyString(operationDate),
    amount,
    label,
    currency,
  };
}

/** Counterparty first, then purpose; both are bank-provided text, never a payload. */
function buildLabel(transaction: FinApiTransaction): string {
  const parts = [transaction.counterpartName, transaction.purpose]
    .map((value) => value?.trim() ?? "")
    .filter((value) => value !== "");

  return parts.join(" — ").slice(0, IMPORT_LABEL_MAX);
}

async function syncAccount(input: {
  client: FinApiClient;
  userToken: string;
  workspaceId: string;
  link: BankSyncLink;
  minImportDate: string | undefined;
  counters: BankSyncCounters;
}): Promise<{ failedCode: string | null }> {
  const { client, link, counters } = input;

  if (link.accountArchivedAt !== null) {
    counters.rejected += 1;
    return { failedCode: "ACCOUNT_ARCHIVED" };
  }

  if (link.currency !== link.accountCurrency) {
    counters.rejected += 1;
    return { failedCode: "CURRENCY_MISMATCH" };
  }

  let fetched: Awaited<ReturnType<FinApiClient["listTransactions"]>>;

  try {
    fetched = await client.listTransactions({
      userToken: input.userToken,
      accountIds: [link.externalAccountId],
      minImportDate: input.minImportDate,
      pageSize: 500,
      maxPages: 20,
    });
  } catch (error) {
    counters.failed += 1;
    return { failedCode: errorCode(error) };
  }

  counters.fetched += fetched.transactions.length;

  // Pending transactions are intentionally not imported. A bank/interface that does not
  // expose them counts zero; that is not a failed synchronisation.
  try {
    const pending = await client.listPendingTransactions({
      userToken: input.userToken,
      accountIds: [link.externalAccountId],
      pageSize: 500,
      maxPages: 5,
    });
    counters.skippedPending += pending.transactions.length;
  } catch {
    // Pending is unavailable: the booked import continues.
  }

  const prepared = fetched.transactions
    .map((transaction) => prepareTransaction(transaction, link, counters))
    .filter((transaction): transaction is PreparedTransaction => transaction !== null);

  if (prepared.length === 0) {
    return {
      failedCode: fetched.truncated ? "TRANSACTIONS_TRUNCATED" : null,
    };
  }

  const refs = prepared.map((transaction) => transaction.externalRef);
  const [ignored, existingRows] = await Promise.all([
    listIgnoredRefs(input.workspaceId, refs),
    listTransactionsByExternalRef(link.accountId, refs),
  ]);
  const existingByRef = new Map(
    existingRows.map((row) => [row.externalRef, row]),
  );

  const dates = prepared.map((transaction) => transaction.operationDate.getTime());
  const { candidates, truncated: duplicateScanTruncated } =
    await listDuplicateCandidates(
      link.accountId,
      new Date(Math.min(...dates)),
      new Date(Math.max(...dates)),
    );

  if (duplicateScanTruncated) {
    counters.duplicateScanTruncated = true;
  }

  const duplicateKeys = new Set(
    candidates.map(
      (candidate) =>
        `${toDateOnlyString(candidate.operationDate)}|${normaliseLabelForDuplicate(candidate.label)}|${new Decimal(candidate.amount).toFixed(2)}`,
    ),
  );

  const rows: ImportedTransactionInput[] = [];

  for (const transaction of prepared) {
    if (ignored.has(transaction.externalRef)) {
      counters.skippedIgnored += 1;
      continue;
    }

    const existing = existingByRef.get(transaction.externalRef);
    if (existing) {
      const unchanged =
        toDateOnlyString(existing.operationDate) === transaction.dateKey &&
        normaliseLabelForDuplicate(existing.label) ===
          normaliseLabelForDuplicate(transaction.label) &&
        new Decimal(existing.amount).toFixed(2) === transaction.amount;

      if (unchanged) {
        counters.skippedDuplicates += 1;
      } else {
        // The bank changed an already-imported transaction: record a discrepancy,
        // never rewrite the local row.
        counters.changed += 1;
      }
      continue;
    }

    const identity = `${transaction.dateKey}|${normaliseLabelForDuplicate(transaction.label)}|${transaction.amount}`;
    if (duplicateKeys.has(identity)) {
      counters.skippedDuplicates += 1;
      continue;
    }

    rows.push({
      workspaceId: input.workspaceId,
      userId: link.accountUserId,
      scope: link.accountScope,
      accountId: link.accountId,
      type: new Decimal(transaction.amount).isNegative() ? "EXPENSE" : "INCOME",
      label: transaction.label,
      amount: transaction.amount,
      currency: transaction.currency,
      operationDate: transaction.operationDate,
      externalRef: transaction.externalRef,
    });
  }

  if (rows.length > 0) {
    try {
      const created = await createImportedTransactions(rows);
      counters.created += created;
      // A concurrent sync or a unique constraint may skip a row; it was not created.
      counters.skippedDuplicates += rows.length - created;
    } catch {
      counters.failed += rows.length;
      return { failedCode: "DB_WRITE_FAILED" };
    }
  }

  return {
    failedCode: fetched.truncated ? "TRANSACTIONS_TRUNCATED" : null,
  };
}

/**
 * Runs one synchronisation for one connection. The caller supplies the workspace
 * scope; a foreign connection is indistinguishable from an unknown one.
 */
async function auditRun(input: {
  connection: { id: string; workspaceId: string };
  trigger: "manual" | "scheduled";
  actorId: string | null;
  status: "SYNCHRONISED" | "PARTIAL" | "FAILED";
  code?: string | null;
  counters: BankSyncCounters;
}): Promise<void> {
  await recordAuditEventSafely({
    workspaceId: input.connection.workspaceId,
    actorId: input.actorId,
    action: "bank.sync",
    entityType: "BANK_CONNECTION",
    entityId: input.connection.id,
    outcome: input.status === "FAILED" ? "FAILED" : "SUCCESS",
    metadata: {
      trigger: input.trigger,
      status: input.status,
      ...(input.code ? { code: input.code } : {}),
      fetched: input.counters.fetched,
      created: input.counters.created,
      skippedDuplicates: input.counters.skippedDuplicates,
      skippedPending: input.counters.skippedPending,
      skippedIgnored: input.counters.skippedIgnored,
      rejected: input.counters.rejected,
      failed: input.counters.failed,
      changed: input.counters.changed,
    },
  });
}

/**
 * Runs one synchronisation for one connection. The caller supplies the workspace
 * scope; a foreign connection is indistinguishable from an unknown one.
 *
 * A manual run (`trigger: "manual"`) gets a short cooldown; any run is capped at four
 * provider updates per UTC day. A 401/451 from finAPI marks the connection
 * `REAUTH_REQUIRED` and stops the remaining accounts until the owner reauthorises.
 */
export async function synchroniseBankConnection(input: {
  workspaceId: string;
  connectionId: string;
  dependencies?: BankSyncDependencies;
}): Promise<BankSyncResult> {
  const now = input.dependencies?.now ?? new Date();
  const trigger = input.dependencies?.trigger ?? "scheduled";
  const actorId = input.dependencies?.actorId ?? null;

  const connection = await findConnectionForWorkspace(
    input.workspaceId,
    input.connectionId,
  );

  if (!connection) {
    return { status: "SKIPPED", reason: "NOT_FOUND" };
  }

  if (connection.status === "REAUTH_REQUIRED") {
    return { status: "SKIPPED", reason: "REAUTH_REQUIRED" };
  }

  if (connection.status !== "CONNECTED") {
    return { status: "SKIPPED", reason: "NOT_CONNECTED" };
  }

  if (!connection.externalConnectionId || !connection.identity) {
    return { status: "SKIPPED", reason: "IDENTITY_UNREADABLE" };
  }

  const links = await listBankLinksForSync(connection.id);
  if (links.length === 0) {
    return { status: "SKIPPED", reason: "NO_MAPPING" };
  }

  const client = clientFor(input.dependencies?.fetchImpl);
  if (!client) {
    return { status: "SKIPPED", reason: "NOT_CONFIGURED" };
  }

  const claim = await claimBankSync(connection.id, now, {
    cooldownMs:
      trigger === "manual"
        ? BANK_MANUAL_SYNC_COOLDOWN_SECONDS * 1000
        : undefined,
  });

  if (claim.status !== "CLAIMED") {
    const reason: BankSyncSkipReason =
      claim.status === "RUNNING"
        ? "SKIPPED_RUNNING"
        : claim.status === "COOLDOWN"
          ? "REFRESH_COOLDOWN"
          : claim.status === "DAILY_LIMIT"
            ? "DAILY_LIMIT"
            : "NOT_CONNECTED";

    return { status: "SKIPPED", reason };
  }

  const counters = emptyBankSyncCounters();

  try {
    let userToken: string;

    try {
      userToken = await client.createUserToken(connection.identity);
    } catch (error) {
      const code = errorCode(error);
      await finishBankSync({
        connectionId: connection.id,
        lastSyncError: code,
        counters,
      });
      await auditRun({
        connection,
        trigger,
        actorId,
        status: "FAILED",
        code,
        counters,
      });
      return { status: "FAILED", code, counters };
    }

    const minImportDate = connection.lastSyncedAt
      ? toDateOnlyString(
          new Date(connection.lastSyncedAt.getTime() - WEEK_MS),
        )
      : undefined;

    let anyFailure = false;
    let firstFailure: string | null = null;
    let reauthRequired = false;

    for (const link of links) {
      const outcome = await syncAccount({
        client,
        userToken,
        workspaceId: connection.workspaceId,
        link,
        minImportDate,
        counters,
      });

      if (outcome.failedCode) {
        anyFailure = true;
        firstFailure ??= outcome.failedCode;

        if (
          outcome.failedCode === "UNAUTHORIZED" ||
          outcome.failedCode === "REAUTH_REQUIRED"
        ) {
          reauthRequired = true;
          break;
        }
      }
    }

    if (reauthRequired) {
      await markConnectionStatus({
        connectionId: connection.id,
        status: "REAUTH_REQUIRED",
        lastSyncError: firstFailure,
      });
    }

    if (anyFailure) {
      await finishBankSync({
        connectionId: connection.id,
        lastSyncError: firstFailure ?? "PARTIAL",
        counters,
      });
      await auditRun({
        connection,
        trigger,
        actorId,
        status: "PARTIAL",
        code: firstFailure,
        counters,
      });
      return {
        status: "PARTIAL",
        code: firstFailure ?? "PARTIAL",
        counters,
      };
    }

    await finishBankSync({
      connectionId: connection.id,
      lastSyncedAt: now,
      lastSyncError: null,
      counters,
    });
    await auditRun({
      connection,
      trigger,
      actorId,
      status: "SYNCHRONISED",
      counters,
    });

    return { status: "SYNCHRONISED", counters, lastSyncedAt: now };
  } catch (error) {
    const code = errorCode(error);
    await finishBankSync({
      connectionId: connection.id,
      lastSyncError: code,
      counters,
    }).catch(() => undefined);
    await auditRun({
      connection,
      trigger,
      actorId,
      status: "FAILED",
      code,
      counters,
    });
    return { status: "FAILED", code, counters };
  } finally {
    await releaseBankSync(connection.id).catch(() => undefined);
  }
}
