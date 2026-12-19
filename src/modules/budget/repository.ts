import Decimal from "decimal.js";
import { randomUUID } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { isUniqueConstraintError } from "@/lib/actions";
import { getPrisma } from "@/lib/db";
import { assertCurrency, type Currency } from "@/lib/money";
import {
  canChangeScope,
  canRead,
  canWrite,
  visibleTo,
  writableBy,
  type RecordScope,
  type Viewer,
} from "@/modules/identity/scope";
import type {
  AccountSummary,
  AccountType,
  BudgetIdentity,
  BudgetRecord,
  CategoryKind,
  CategorySummary,
  TransactionRecord,
  TransactionType,
} from "./domain";
import type { SalaryRateRecord, SalarySettingRecord, WorkDayRecord, WorkDayStatus } from "./salary";
import {
  plannedOccurrences,
  type ForecastType,
  type RecurrenceFrequency,
  type RecurringEntryRecord,
  type RecurringOccurrenceRecord,
  type RecurringOccurrenceStatus,
} from "./recurrence";
import type { GoalContributionRecord, GoalRecord, GoalStatus } from "./goals";
import type {
  HouseholdBudgetRow,
  HouseholdContributionRow,
  HouseholdGoalRow,
  HouseholdTransactionRow,
} from "./household";
import {
  RecommendationAlreadyDecidedError,
  writeOpenRecommendationDecision,
} from "@/modules/recommendations/repository";
import {
  BUDGET_RECOMMENDATION_KIND,
  parseBudgetRecommendationAction,
  parseBudgetRecommendationPreviousState,
  type BudgetRecommendation,
  type BudgetRecurringRow,
  type RecommendationBudgetRow,
  type RecommendationHistoryRow,
} from "./recommendations";
import type { LabelUsage } from "./suggestions";
import { signedTransferLegs } from "./transfers";

/**
 * Budget persistence.
 *
 * Every function takes the workspace identifier and filters on it: a query that
 * forgets the workspace would expose another workspace's data. A foreign workspace's
 * row reads as "not found", like an unknown one.
 */

export const TRANSACTION_SORTS = ["date", "amount", "label"] as const;
export type TransactionSort = (typeof TRANSACTION_SORTS)[number];

export type TransactionFilters = {
  from?: Date;
  to?: Date;
  accountId?: string;
  categoryId?: string;
  type?: TransactionType;
  search?: string;
  /** `true` = only reconciled rows, `false` = only unchecked ones, absent = all. */
  reconciled?: boolean;
  /** Whitelisted sort column; the default is the operation date. */
  sort?: TransactionSort;
  dir?: "asc" | "desc";
  /** Rows to skip, for pagination. */
  skip?: number;
  take?: number;
};

/** The table page size; exported so the pagination UI and the read cannot drift apart. */
export const TRANSACTION_PAGE_SIZE = 200;

/** The shared `where` of every filtered transaction read (list, count, export). */
function transactionWhere(viewer: Viewer, filters: TransactionFilters) {
  return {
    workspaceId: viewer.workspaceId,
    // Both the transaction and its account must be visible: a shared row recorded on a
    // private account would otherwise name an account its reader cannot see.
    AND: [visibleTo(viewer), { account: visibleTo(viewer) }],
    ...(filters.accountId ? { accountId: filters.accountId } : {}),
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.type ? { type: filters.type } : {}),
    ...(filters.search
      ? { label: { contains: filters.search, mode: "insensitive" as const } }
      : {}),
    ...(filters.reconciled === undefined
      ? {}
      : filters.reconciled
        ? { reconciledAt: { not: null } }
        : { reconciledAt: null }),
    ...(filters.from || filters.to
      ? {
          operationDate: {
            // The upper bound is exclusive: see `monthRange`.
            ...(filters.from ? { gte: filters.from } : {}),
            ...(filters.to ? { lt: filters.to } : {}),
          },
        }
      : {}),
  };
}

/** The sort whitelist, applied with a stable tiebreak on the operation date. */
function transactionOrderBy(
  filters: TransactionFilters,
): { operationDate?: "asc" | "desc"; createdAt?: "asc" | "desc"; amount?: "asc" | "desc"; label?: "asc" | "desc" }[] {
  const dir = filters.dir ?? "desc";

  switch (filters.sort) {
    case "amount":
      return [{ amount: dir }, { operationDate: "desc" }, { createdAt: "desc" }];
    case "label":
      return [{ label: dir }, { operationDate: "desc" }, { createdAt: "desc" }];
    default:
      return [{ operationDate: dir }, { createdAt: dir }];
  }
}

export async function listAccounts(viewer: Viewer): Promise<AccountSummary[]> {
  const rows = await getPrisma().account.findMany({
    where: { workspaceId: viewer.workspaceId, archivedAt: null, ...visibleTo(viewer) },
    orderBy: { name: "asc" },
    select: { id: true, name: true, type: true, currency: true },
  });

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type as AccountType,
    currency: assertCurrency(row.currency),
  }));
}

export async function listCategories(workspaceId: string): Promise<CategorySummary[]> {
  const rows = await getPrisma().category.findMany({
    where: { workspaceId },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
    select: { id: true, name: true, kind: true },
  });

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
  }));
}

/**
 * Columns every transaction read shares.
 *
 * The table and the edition form must show the same row, so the projection lives in one
 * place: two `select` clauses that drift apart are how a field ends up editable in one
 * view and missing from the other.
 */
const TRANSACTION_SELECT = {
  id: true,
  type: true,
  amount: true,
  currency: true,
  operationDate: true,
  label: true,
  accountId: true,
  categoryId: true,
  notes: true,
  externalRef: true,
  transferGroupId: true,
  reconciledAt: true,
  createdAt: true,
  scope: true,
  userId: true,
  account: { select: { name: true } },
  category: { select: { name: true } },
} as const;

/** Declared structurally, so the mapper does not depend on the generated client type. */
type TransactionRow = {
  id: string;
  type: string;
  amount: { toString(): string };
  currency: string;
  operationDate: Date;
  label: string;
  accountId: string;
  categoryId: string | null;
  notes: string | null;
  externalRef: string | null;
  transferGroupId: string | null;
  reconciledAt: Date | null;
  createdAt: Date;
  scope: string;
  userId: string | null;
  account: { name: string };
  category: { name: string } | null;
};

function toTransactionRecord(row: TransactionRow, viewerId: string): TransactionRecord {
  const scope = row.scope as RecordScope;
  return {
    id: row.id,
    type: row.type as TransactionType,
    // Prisma exposes a numeric type: converting through its string form keeps the
    // value exact and gives the domain a plain decimal.js instance.
    amount: new Decimal(row.amount.toString()),
    currency: assertCurrency(row.currency),
    operationDate: row.operationDate,
    label: row.label,
    accountId: row.accountId,
    accountName: row.account.name,
    categoryId: row.categoryId,
    categoryName: row.category?.name ?? null,
    notes: row.notes,
    externalRef: row.externalRef,
    transferGroupId: row.transferGroupId,
    reconciledAt: row.reconciledAt,
    createdAt: row.createdAt,
    scope,
    canEdit: canWrite({ scope, userId: row.userId }, viewerId),
    canChangeScope: canChangeScope({ userId: row.userId }, viewerId),
  };
}

export async function listTransactions(
  viewer: Viewer,
  filters: TransactionFilters = {},
): Promise<TransactionRecord[]> {
  const rows = await getPrisma().transaction.findMany({
    where: transactionWhere(viewer, filters),
    orderBy: transactionOrderBy(filters),
    ...(filters.skip ? { skip: filters.skip } : {}),
    take: filters.take ?? TRANSACTION_PAGE_SIZE,
    select: TRANSACTION_SELECT,
  });

  return rows.map((row) => toTransactionRecord(row, viewer.userId));
}

/**
 * One transaction, scoped to its owner.
 *
 * Read before an edition so the form shows what the row actually holds, rather than what
 * a query string asked for: an identifier belonging to someone else returns nothing.
 */
export async function findTransaction(
  viewer: Viewer,
  transactionId: string,
): Promise<TransactionRecord | null> {
  const row = await getPrisma().transaction.findFirst({
    where: {
      id: transactionId,
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
    },
    select: TRANSACTION_SELECT,
  });

  return row ? toTransactionRecord(row, viewer.userId) : null;
}

/**
 * One transaction by its import reference, owner-scoped.
 *
 * The salary booking stores a stable reference (`salary:2026-10`) so its tab can tell
 * "already recorded" from "to record" without matching on a label, which the owner may
 * have edited afterwards.
 */
export async function findTransactionByExternalRef(
  viewer: Viewer,
  externalRef: string,
): Promise<TransactionRecord | null> {
  const row = await getPrisma().transaction.findFirst({
    where: {
      workspaceId: viewer.workspaceId,
      externalRef,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
    },
    select: TRANSACTION_SELECT,
  });

  return row ? toTransactionRecord(row, viewer.userId) : null;
}

/** Counts the filtered rows, so the table can render an honest "page 2 of N". */
export async function countTransactions(
  viewer: Viewer,
  filters: TransactionFilters = {},
): Promise<number> {
  return getPrisma().transaction.count({ where: transactionWhere(viewer, filters) });
}

/** Signed transaction amounts for the full filtered result, grouped by currency. */
export async function sumTransactionAmountsByCurrency(
  viewer: Viewer,
  filters: TransactionFilters = {},
): Promise<Map<Currency, Decimal>> {
  const rows = await getPrisma().transaction.groupBy({
    by: ["currency"],
    where: transactionWhere(viewer, filters),
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => [
      assertCurrency(row.currency),
      new Decimal(row._sum.amount?.toString() ?? "0"),
    ]),
  );
}

/**
 * Distinct labels the owner already typed, bounded before being ranked.
 *
 * The bound is on the most used labels on purpose: the ranking in
 * `buildLabelSuggestions` keeps twenty of them, so reading every distinct label of a
 * long history would fetch rows that can never be shown.
 */
export const LABEL_HISTORY_LIMIT = 200;

/**
 * Labels already used, with how often and how recently.
 *
 * Grouped in the database rather than read from the last page of transactions: a label
 * used every month for a year would otherwise be pushed out by one busy week, and a
 * suggestion list that forgets the rent is worse than no list at all.
 *
 * Case is not folded here. Near-duplicate spellings are merged in the module, which is
 * the only place that decides what counts as the same label.
 */
export async function listLabelHistory(
  viewer: Viewer,
  limit: number = LABEL_HISTORY_LIMIT,
): Promise<LabelUsage[]> {
  const rows = await getPrisma().transaction.groupBy({
    by: ["label"],
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
    },
    _count: { _all: true },
    _max: { operationDate: true },
    orderBy: { _count: { label: "desc" } },
    take: limit,
  });

  return rows.map((row) => ({
    label: row.label,
    usageCount: row._count._all,
    // Prisma types an aggregate as nullable even though `operationDate` is NOT NULL.
    // The fallback only affects the ordering of a case that cannot occur.
    lastUsedOn: row._max.operationDate ?? new Date(0),
  }));
}

/**
 * Rows a chart window may read.
 *
 * A year of manual entries is far below this bound. It exists so a pathological
 * window cannot pull an unbounded result set into the page, and reaching it is
 * reported through `truncated`: a chart that quietly under-reports a year would be
 * exactly the kind of silent lie this dashboard avoids.
 */
export const SERIES_ROW_LIMIT = 5000;

/**
 * Transactions covering a full window, for the charts.
 *
 * Deliberately separate from `listTransactions`: the table shows a page, a series
 * needs every row of its window, and the two bounds are different on purpose.
 */
export async function listTransactionsForSeries(
  viewer: Viewer,
  filters: TransactionFilters,
): Promise<{ transactions: TransactionRecord[]; truncated: boolean }> {
  // One row more than the bound: its presence is what proves the window was cut.
  const rows = await listTransactions(viewer, { ...filters, take: SERIES_ROW_LIMIT + 1 });
  const truncated = rows.length > SERIES_ROW_LIMIT;

  return { transactions: truncated ? rows.slice(0, SERIES_ROW_LIMIT) : rows, truncated };
}

/**
 * Deletes one transaction of this owner — or, when it belongs to a linked transfer,
 * the whole group.
 *
 * Both legs of a virement are one movement: deleting one half would leave the other
 * dangling and unbalanced. The returned counters let the action say exactly what was
 * removed, rather than a generic "deleted".
 */
export async function deleteTransaction(
  viewer: Viewer,
  transactionId: string,
): Promise<{ deleted: boolean; deletedCount: number; grouped: boolean }> {
  const prisma = getPrisma();
  const row = await prisma.transaction.findFirst({
    where: {
      id: transactionId,
      workspaceId: viewer.workspaceId,
      ...writableBy(viewer),
      account: visibleTo(viewer),
    },
    select: { transferGroupId: true },
  });

  if (!row) {
    return { deleted: false, deletedCount: 0, grouped: false };
  }

  const where = row.transferGroupId
    ? {
        workspaceId: viewer.workspaceId,
        transferGroupId: row.transferGroupId,
        ...writableBy(viewer),
      }
    : { id: transactionId, workspaceId: viewer.workspaceId, ...writableBy(viewer) };

  // One transaction: the deletion and the tombstones for imported bank rows land
  // together, so a deleted bank transaction can never come back on the next sync.
  return prisma.$transaction(async (tx) => {
    const rows = await tx.transaction.findMany({
      where,
      select: { externalRef: true },
    });
    const ignoredRefs = rows
      .map((candidate) => candidate.externalRef)
      .filter(
        (ref): ref is string =>
          typeof ref === "string" && ref.startsWith("finapi:"),
      );

    const { count } = await tx.transaction.deleteMany({ where });

    if (ignoredRefs.length > 0) {
      await tx.bankIgnoredTransaction.createMany({
        data: ignoredRefs.map((externalRef) => ({
          workspaceId: viewer.workspaceId,
          externalRef,
          reason: "deleted_imported",
        })),
        skipDuplicates: true,
      });
    }

    return {
      deleted: count > 0,
      deletedCount: count,
      grouped: row.transferGroupId !== null,
    };
  });
}

/**
 * Owner-scoped account lookup.
 *
 * An identifier coming from a form is never trusted: filtering on `workspaceId` means
 * a foreign identifier is simply not found. The account also carries the currency
 * of the transactions recorded on it.
 */
export async function findAccount(
  viewer: Viewer,
  accountId: string,
): Promise<AccountSummary | null> {
  const row = await getPrisma().account.findFirst({
    where: {
      id: accountId,
      workspaceId: viewer.workspaceId,
      archivedAt: null,
      ...visibleTo(viewer),
    },
    select: { id: true, name: true, type: true, currency: true },
  });

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    name: row.name,
    type: row.type as AccountType,
    currency: assertCurrency(row.currency),
  };
}

/** Owner-scoped category lookup, used the same way as `findAccount`. */
export async function findCategory(
  workspaceId: string,
  categoryId: string,
): Promise<CategorySummary | null> {
  const row = await getPrisma().category.findFirst({
    where: { id: categoryId, workspaceId },
    select: { id: true, name: true, kind: true },
  });

  return row ? { id: row.id, name: row.name, kind: row.kind } : null;
}

/**
 * A category by name and kind, created on first use when the owner does not have it yet.
 *
 * Used to guarantee the default category a feature names (« Salaire » for the salary
 * booking): an owner who never created one still needs it. The unique (workspaceId, name,
 * kind) is the race guard — a lost race re-reads the row the other request created
 * instead of failing.
 */
export async function ensureCategory(input: {
  workspaceId: string;
  name: string;
  kind: CategoryKind;
}): Promise<CategorySummary> {
  const where = { workspaceId: input.workspaceId, name: input.name, kind: input.kind };
  const select = { id: true, name: true, kind: true } as const;

  const existing = await getPrisma().category.findFirst({ where, select });
  if (existing) {
    return existing;
  }

  try {
    return await getPrisma().category.create({
      data: { workspaceId: input.workspaceId, name: input.name, kind: input.kind },
      select,
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }

    const raced = await getPrisma().category.findFirst({ where, select });
    if (!raced) {
      throw error;
    }

    return raced;
  }
}

/**
 * Light owner-scoped transaction lookup.
 *
 * Used to link a real-estate cashflow entry to a transaction: the entry stores
 * no amount of its own, so it needs the transaction's currency and label.
 */
export async function findTransactionRef(
  viewer: Viewer,
  transactionId: string,
): Promise<{ id: string; label: string; currency: Currency } | null> {
  const row = await getPrisma().transaction.findFirst({
    where: {
      id: transactionId,
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
    },
    select: { id: true, label: true, currency: true },
  });

  return row ? { id: row.id, label: row.label, currency: assertCurrency(row.currency) } : null;
}

export async function createAccount(input: {
  workspaceId: string;
  userId: string;
  scope: RecordScope;
  name: string;
  type: AccountType;
  currency: Currency;
  lowBalanceThreshold: Decimal | null;
}): Promise<{ id: string }> {
  return getPrisma().account.create({
    data: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      scope: input.scope,
      name: input.name.trim(),
      type: input.type,
      currency: input.currency,
      lowBalanceThreshold: input.lowBalanceThreshold?.toFixed(2) ?? null,
    },
    select: { id: true },
  });
}

/** The management view of accounts: archived state included, balances joined by the caller. */
export type AccountManagementRecord = {
  id: string;
  name: string;
  type: AccountType;
  currency: Currency;
  lowBalanceThreshold: Decimal | null;
  archivedAt: Date | null;
  scope: RecordScope;
  canEdit: boolean;
  canChangeScope: boolean;
};

function toAccountManagementRecord(
  row: {
    id: string;
    name: string;
    type: string;
    currency: string;
    lowBalanceThreshold: { toString(): string } | null;
    archivedAt: Date | null;
    scope: string;
    userId: string | null;
  },
  viewerId: string,
): AccountManagementRecord {
  const scope = row.scope as RecordScope;
  return {
    id: row.id,
    name: row.name,
    type: row.type as AccountType,
    currency: assertCurrency(row.currency),
    lowBalanceThreshold:
      row.lowBalanceThreshold === null
        ? null
        : new Decimal(row.lowBalanceThreshold.toString()),
    archivedAt: row.archivedAt,
    scope,
    canEdit: canWrite({ scope, userId: row.userId }, viewerId),
    canChangeScope: canChangeScope({ userId: row.userId }, viewerId),
  };
}

/** Every visible account, archived ones included, oldest first. */
export async function listAccountsForManagement(
  viewer: Viewer,
): Promise<AccountManagementRecord[]> {
  const rows = await getPrisma().account.findMany({
    where: { workspaceId: viewer.workspaceId, ...visibleTo(viewer) },
    orderBy: [{ createdAt: "asc" }],
    select: {
      id: true,
      name: true,
      type: true,
      currency: true,
      lowBalanceThreshold: true,
      archivedAt: true,
      scope: true,
      userId: true,
    },
  });

  return rows.map((row) => toAccountManagementRecord(row, viewer.userId));
}

/** One account by identifier, archived ones included; used by the management screen. */
export async function findManagedAccount(
  viewer: Viewer,
  accountId: string,
): Promise<AccountManagementRecord | null> {
  const row = await getPrisma().account.findFirst({
    where: { id: accountId, workspaceId: viewer.workspaceId, ...visibleTo(viewer) },
    select: {
      id: true,
      name: true,
      type: true,
      currency: true,
      lowBalanceThreshold: true,
      archivedAt: true,
      scope: true,
      userId: true,
    },
  });

  return row ? toAccountManagementRecord(row, viewer.userId) : null;
}

/** How many transactions the account holds, used before a currency change. */
export async function countAccountTransactions(
  viewer: Viewer,
  accountId: string,
): Promise<number> {
  return getPrisma().transaction.count({
    where: { workspaceId: viewer.workspaceId, accountId },
  });
}

/** Replaces the editable fields of one account; `false` means "gone or not yours". */
export async function updateAccount(
  viewer: Viewer,
  accountId: string,
  input: {
    name: string;
    type: AccountType;
    currency: Currency;
    lowBalanceThreshold: Decimal | null;
    /** Absent means "unchanged"; only the creator actually moves the scope. */
    scope?: RecordScope;
  },
): Promise<boolean> {
  const prisma = getPrisma();

  if (input.scope !== undefined) {
    await prisma.account.updateMany({
      where: {
        id: accountId,
        workspaceId: viewer.workspaceId,
        userId: viewer.userId,
      },
      data: { scope: input.scope },
    });
  }

  const { count } = await prisma.account.updateMany({
    where: { id: accountId, workspaceId: viewer.workspaceId, ...writableBy(viewer) },
    data: {
      name: input.name.trim(),
      type: input.type,
      currency: input.currency,
      lowBalanceThreshold: input.lowBalanceThreshold?.toFixed(2) ?? null,
    },
  });

  return count === 1;
}

/**
 * Archives or restores an account.
 *
 * Archiving is the honest alternative to deletion: the account disappears from the entry
 * forms and the alert engine, while its history stays readable. Restoring only clears the
 * stamp — nothing else about the account changes.
 */
export async function setAccountArchived(
  viewer: Viewer,
  accountId: string,
  archived: boolean,
): Promise<boolean> {
  const { count } = await getPrisma().account.updateMany({
    where: { id: accountId, workspaceId: viewer.workspaceId, ...writableBy(viewer) },
    data: { archivedAt: archived ? new Date() : null },
  });

  return count === 1;
}

export async function createCategory(input: {
  workspaceId: string;
  name: string;
  kind: CategorySummary["kind"];
}): Promise<{ id: string }> {
  return getPrisma().category.create({
    data: { workspaceId: input.workspaceId, name: input.name.trim(), kind: input.kind },
    select: { id: true },
  });
}

/** How many transactions the category carries, used before a kind change. */
export async function countCategoryTransactions(
  workspaceId: string,
  categoryId: string,
): Promise<number> {
  return getPrisma().transaction.count({ where: { workspaceId, categoryId } });
}

/**
 * What hangs off a category, per reference kind. Used before a kind change: moving an
 * expense category to income would re-label existing envelopes and transactions.
 */
export async function countCategoryReferences(
  workspaceId: string,
  categoryId: string,
): Promise<{ transactions: number; budgets: number; recurring: number }> {
  const prisma = getPrisma();
  const [transactions, budgets, recurring] = await Promise.all([
    prisma.transaction.count({ where: { workspaceId, categoryId } }),
    prisma.budget.count({ where: { workspaceId, categoryId } }),
    prisma.recurringEntry.count({ where: { workspaceId, categoryId } }),
  ]);

  return { transactions, budgets, recurring };
}

/** Renames a category, or moves it between kinds. `false` means "gone or not yours". */
export async function updateCategory(
  workspaceId: string,
  categoryId: string,
  input: { name: string; kind: CategoryKind },
): Promise<boolean> {
  const { count } = await getPrisma().category.updateMany({
    where: { id: categoryId, workspaceId },
    data: { name: input.name.trim(), kind: input.kind },
  });

  return count === 1;
}

/** One category with how much of the owner's data hangs off it. */
export type CategoryUsage = {
  id: string;
  name: string;
  kind: CategoryKind;
  transactionCount: number;
  budgetCount: number;
  recurringCount: number;
};

/**
 * The owner's categories with their usage counts, so the management screen can warn
 * before a kind change, a merge or a deletion instead of surprising the owner.
 */
export async function listCategoryUsage(viewer: Viewer): Promise<CategoryUsage[]> {
  const prisma = getPrisma();
  const [categories, transactions, budgets, recurring] = await Promise.all([
    listCategories(viewer.workspaceId),
    prisma.transaction.groupBy({
      by: ["categoryId"],
      where: {
        workspaceId: viewer.workspaceId,
        categoryId: { not: null },
        ...visibleTo(viewer),
        account: visibleTo(viewer),
      },
      _count: { _all: true },
    }),
    prisma.budget.groupBy({
      by: ["categoryId"],
      where: { workspaceId: viewer.workspaceId, ...visibleTo(viewer) },
      _count: { _all: true },
    }),
    prisma.recurringEntry.groupBy({
      by: ["categoryId"],
      where: {
        workspaceId: viewer.workspaceId,
        categoryId: { not: null },
        account: visibleTo(viewer),
      },
      _count: { _all: true },
    }),
  ]);

  const transactionCounts = new Map(
    transactions.map((row) => [row.categoryId, row._count._all]),
  );
  const budgetCounts = new Map(budgets.map((row) => [row.categoryId, row._count._all]));
  const recurringCounts = new Map(
    recurring.map((row) => [row.categoryId, row._count._all]),
  );

  return categories.map((category) => ({
    id: category.id,
    name: category.name,
    kind: category.kind,
    transactionCount: transactionCounts.get(category.id) ?? 0,
    budgetCount: budgetCounts.get(category.id) ?? 0,
    recurringCount: recurringCounts.get(category.id) ?? 0,
  }));
}

export type CategoryMergeSummary = {
  movedTransactions: number;
  movedRecurring: number;
  movedBudgets: number;
  /** Source budgets the target already covered: deleted, and counted out loud. */
  droppedBudgets: number;
};

/**
 * Merges one category into another, in a single transaction.
 *
 * Transactions and recurring series are repointed, budgets move where the target has no
 * budget for the same (year, month, currency) and are deleted where it has one — the
 * target's plan already covers that period, and the counter reports the deletion so it is
 * never silent. The source row is deleted last; a lost race mid-way rolls everything back.
 * `null` means the source does not exist (or is not the owner's).
 */
export async function mergeCategories(
  workspaceId: string,
  sourceId: string,
  targetId: string,
): Promise<CategoryMergeSummary | null> {
  const prisma = getPrisma();

  return prisma.$transaction(async (tx) => {
    const source = await tx.category.findFirst({ where: { id: sourceId, workspaceId } });
    if (!source) {
      return null;
    }

    const movedTransactions = (
      await tx.transaction.updateMany({
        where: { workspaceId, categoryId: sourceId },
        data: { categoryId: targetId },
      })
    ).count;

    const movedRecurring = (
      await tx.recurringEntry.updateMany({
        where: { workspaceId, categoryId: sourceId },
        data: { categoryId: targetId },
      })
    ).count;

    const sourceBudgets = await tx.budget.findMany({
      where: { workspaceId, categoryId: sourceId },
      select: { id: true, year: true, month: true, currency: true },
    });
    const targetKeys = new Set(
      (
        await tx.budget.findMany({
          where: { workspaceId, categoryId: targetId },
          select: { year: true, month: true, currency: true },
        })
      ).map((budget) => `${budget.year}-${budget.month}-${budget.currency}`),
    );

    const conflicting = sourceBudgets
      .filter((budget) => targetKeys.has(`${budget.year}-${budget.month}-${budget.currency}`))
      .map((budget) => budget.id);
    const movable = sourceBudgets
      .filter((budget) => !targetKeys.has(`${budget.year}-${budget.month}-${budget.currency}`))
      .map((budget) => budget.id);

    const movedBudgets =
      movable.length === 0
        ? 0
        : (
            await tx.budget.updateMany({
              where: { workspaceId, id: { in: movable } },
              data: { categoryId: targetId },
            })
          ).count;

    const droppedBudgets =
      conflicting.length === 0
        ? 0
        : (
            await tx.budget.deleteMany({
              where: { workspaceId, id: { in: conflicting } },
            })
          ).count;

    const { count } = await tx.category.deleteMany({ where: { id: sourceId, workspaceId } });
    if (count !== 1) {
      // Rolling back beats a half-merged state: every write above is replayed or none is.
      throw new Error("Category merge could not delete its source row");
    }

    return { movedTransactions, movedRecurring, movedBudgets, droppedBudgets };
  });
}

/**
 * Deletes one category of this owner; `false` means "already gone or not yours".
 *
 * The schema rules take it from there: transactions lose their category (never their
 * amount), recurring series lose it too, and the category's budgets go with it — which
 * is why the UI shows the counts before asking for confirmation.
 */
export async function deleteCategory(
  workspaceId: string,
  categoryId: string,
): Promise<boolean> {
  const { count } = await getPrisma().category.deleteMany({
    where: { id: categoryId, workspaceId },
  });

  return count === 1;
}

/**
 * Creates a transaction.
 *
 * `externalRef` is the source identifier of an imported record: the unique
 * constraint on (accountId, externalRef) makes a repeated import fail instead of
 * duplicating a line.
 */
export async function createTransaction(input: {
  workspaceId: string;
  userId: string;
  scope: RecordScope;
  accountId: string;
  categoryId: string | null;
  type: TransactionType;
  label: string;
  amount: Decimal;
  currency: Currency;
  operationDate: Date;
  notes: string | null;
  externalRef?: string | null;
}): Promise<{ id: string }> {
  return getPrisma().transaction.create({
    data: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      scope: input.scope,
      accountId: input.accountId,
      categoryId: input.categoryId,
      type: input.type,
      label: input.label.trim(),
      amount: input.amount.toFixed(2),
      currency: input.currency,
      operationDate: input.operationDate,
      notes: input.notes,
      externalRef: input.externalRef ?? null,
    },
    select: { id: true },
  });
}

/** Fields an edition may replace. `externalRef` is absent on purpose. */
export type TransactionWrite = {
  accountId: string;
  categoryId: string | null;
  type: TransactionType;
  label: string;
  amount: Decimal;
  currency: Currency;
  operationDate: Date;
  notes: string | null;
  /** Absent means "unchanged"; only the creator actually moves the scope. */
  scope?: RecordScope;
};

/**
 * Replaces the editable fields of one transaction.
 *
 * `updateMany` rather than `update`, for the same reason as the deletion: the owner
 * filter belongs in the `where` clause, and the number of written rows tells "edited"
 * from "gone or not yours" without a second read. `externalRef` is left alone, so a
 * corrected import stays marked as an import.
 */
export async function updateTransaction(
  viewer: Viewer,
  transactionId: string,
  input: TransactionWrite,
): Promise<boolean> {
  const prisma = getPrisma();

  if (input.scope !== undefined) {
    await prisma.transaction.updateMany({
      where: {
        id: transactionId,
        workspaceId: viewer.workspaceId,
        userId: viewer.userId,
      },
      data: { scope: input.scope },
    });
  }

  const { count } = await prisma.transaction.updateMany({
    where: {
      id: transactionId,
      workspaceId: viewer.workspaceId,
      ...writableBy(viewer),
      account: visibleTo(viewer),
    },
    data: {
      accountId: input.accountId,
      categoryId: input.categoryId,
      type: input.type,
      label: input.label.trim(),
      amount: input.amount.toFixed(2),
      currency: input.currency,
      operationDate: input.operationDate,
      notes: input.notes,
    },
  });

  return count === 1;
}

/**
 * Writes the two legs of an internal transfer in one transaction.
 *
 * Both rows share a generated `transferGroupId`, so the pair can be shown and removed
 * as one thing afterwards. The amount handed in is the positive magnitude moved; the
 * sign split lives in `signedTransferLegs`, so the storage convention (source negative,
 * destination positive) is stated exactly once. No category is attached: a transfer is
 * neither a receipt nor a cost (see `categoryKindForTransactionType`).
 */
export async function createTransferGroup(input: {
  workspaceId: string;
  userId: string;
  scope: RecordScope;
  fromAccountId: string;
  toAccountId: string;
  currency: Currency;
  /** Positive magnitude; the direction comes from the two accounts. */
  amount: Decimal;
  operationDate: Date;
  sourceLabel: string;
  destinationLabel: string;
  notes: string | null;
}): Promise<{ groupId: string; transactionIds: string[] }> {
  const prisma = getPrisma();
  const groupId = randomUUID();
  const legs = signedTransferLegs(input.amount);

  const shared = {
    workspaceId: input.workspaceId,
    userId: input.userId,
    scope: input.scope,
    categoryId: null,
    type: "TRANSFER" as const,
    currency: input.currency,
    operationDate: input.operationDate,
    notes: input.notes,
    externalRef: null,
    transferGroupId: groupId,
  };

  const [source, destination] = await prisma.$transaction([
    prisma.transaction.create({
      data: {
        ...shared,
        accountId: input.fromAccountId,
        label: input.sourceLabel.trim(),
        amount: legs.out.toFixed(2),
      },
      select: { id: true },
    }),
    prisma.transaction.create({
      data: {
        ...shared,
        accountId: input.toAccountId,
        label: input.destinationLabel.trim(),
        amount: legs.in.toFixed(2),
      },
      select: { id: true },
    }),
  ]);

  return { groupId, transactionIds: [source.id, destination.id] };
}

/**
 * Sets or clears the reconciliation day of one transaction.
 *
 * Only the tick moves: the amount, the date and the account are never touched, so a
 * correction stays the entry form's job. `false` means "gone or not yours".
 */
export async function setTransactionReconciled(
  viewer: Viewer,
  input: {
    transactionId: string;
    reconciled: boolean;
    now?: Date;
  },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const { count } = await getPrisma().transaction.updateMany({
    where: {
      id: input.transactionId,
      workspaceId: viewer.workspaceId,
      ...writableBy(viewer),
      account: visibleTo(viewer),
    },
    data: { reconciledAt: input.reconciled ? day : null },
  });

  return count === 1;
}

/**
 * Monthly budgets.
 *
 * Workspace-scoped like every other read: the tuple (category, year, month, currency) is
 * unique per workspace, and every statement filters on `workspaceId` — a foreign identifier is
 * simply not found.
 */

const BUDGET_SELECT = {
  id: true,
  categoryId: true,
  year: true,
  month: true,
  currency: true,
  amount: true,
  scope: true,
  userId: true,
  category: { select: { name: true, kind: true } },
} as const;

/** Declared structurally, so the mapper does not depend on the generated client type. */
type BudgetRow = {
  id: string;
  categoryId: string;
  year: number;
  month: number;
  currency: string;
  amount: { toString(): string };
  scope: string;
  userId: string | null;
  category: { name: string; kind: string };
};

function toBudgetRecord(row: BudgetRow, viewerId: string): BudgetRecord {
  const scope = row.scope as RecordScope;
  return {
    id: row.id,
    categoryId: row.categoryId,
    categoryName: row.category.name,
    categoryKind: row.category.kind as CategoryKind,
    year: row.year,
    month: row.month,
    currency: assertCurrency(row.currency),
    // Prisma exposes a numeric type: converting through its string form keeps the
    // value exact and gives the domain a plain decimal.js instance.
    amount: new Decimal(row.amount.toString()),
    scope,
    canEdit: canWrite({ scope, userId: row.userId }, viewerId),
    canChangeScope: canChangeScope({ userId: row.userId }, viewerId),
  };
}

/** The budgets of one month, sorted so a currency's rows stay together. */
export async function listBudgets(
  viewer: Viewer,
  period: { year: number; month: number },
): Promise<BudgetRecord[]> {
  const rows = await getPrisma().budget.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      year: period.year,
      month: period.month,
      ...visibleTo(viewer),
    },
    orderBy: [{ currency: "asc" }, { category: { name: "asc" } }],
    select: BUDGET_SELECT,
  });

  return rows.map((row) => toBudgetRecord(row, viewer.userId));
}

/** One month bound of an export window; `undefined` on a side means "unbounded". */
export type BudgetPeriodBound = { year: number; month: number };

/**
 * Budgets over a window of whole months, oldest first, for the CSV export.
 *
 * `year` and `month` are two separate columns, so a range cannot be expressed as one
 * comparison: each bound becomes an `OR` of "a later year" or "this year, from this
 * month". The read is bounded by `take`, which the caller sets one row above its export
 * cap so a cut is provable rather than silent.
 */
export async function listBudgetsInRange(
  viewer: Viewer,
  options: { from?: BudgetPeriodBound; to?: BudgetPeriodBound; take: number },
): Promise<BudgetRecord[]> {
  const bounds = [
    ...(options.from
      ? [
          {
            OR: [
              { year: { gt: options.from.year } },
              { year: options.from.year, month: { gte: options.from.month } },
            ],
          },
        ]
      : []),
    ...(options.to
      ? [
          {
            OR: [
              { year: { lt: options.to.year } },
              { year: options.to.year, month: { lte: options.to.month } },
            ],
          },
        ]
      : []),
  ];

  const rows = await getPrisma().budget.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      ...(bounds.length > 0 ? { AND: bounds } : {}),
    },
    orderBy: [
      { year: "asc" },
      { month: "asc" },
      { currency: "asc" },
      { category: { name: "asc" } },
    ],
    take: options.take,
    select: BUDGET_SELECT,
  });

  return rows.map((row) => toBudgetRecord(row, viewer.userId));
}

/** One budget, scoped to its owner: read before an edition so the form shows the row. */
export async function findBudget(
  viewer: Viewer,
  budgetId: string,
): Promise<BudgetRecord | null> {
  const row = await getPrisma().budget.findFirst({
    where: { id: budgetId, workspaceId: viewer.workspaceId, ...visibleTo(viewer) },
    select: BUDGET_SELECT,
  });

  return row ? toBudgetRecord(row, viewer.userId) : null;
}

/** The row a (category, month, currency) tuple resolves to, if it exists. */
export async function findBudgetByPeriod(
  viewer: Viewer,
  identity: BudgetIdentity,
): Promise<BudgetRecord | null> {
  const row = await getPrisma().budget.findFirst({
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      categoryId: identity.categoryId,
      year: identity.year,
      month: identity.month,
      currency: identity.currency,
    },
    select: BUDGET_SELECT,
  });

  return row ? toBudgetRecord(row, viewer.userId) : null;
}

export async function createBudget(input: {
  workspaceId: string;
  userId: string;
  scope: RecordScope;
  categoryId: string;
  year: number;
  month: number;
  currency: Currency;
  amount: Decimal;
}): Promise<{ id: string }> {
  return getPrisma().budget.create({
    data: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      scope: input.scope,
      categoryId: input.categoryId,
      year: input.year,
      month: input.month,
      currency: input.currency,
      amount: input.amount.toFixed(2),
    },
    select: { id: true },
  });
}

/** Fields an edition may replace: everything except the owner. */
export type BudgetWrite = {
  categoryId: string;
  year: number;
  month: number;
  currency: Currency;
  amount: Decimal;
  /** Absent means "unchanged"; only the creator actually moves the scope. */
  scope?: RecordScope;
};

/**
 * Replaces the editable fields of one budget.
 *
 * `updateMany` + `count === 1`, the same contract as the other edits: the owner filter
 * belongs in the `where` clause, and a foreign identifier matches nothing.
 */
export async function updateBudget(
  viewer: Viewer,
  budgetId: string,
  input: BudgetWrite,
): Promise<boolean> {
  const prisma = getPrisma();

  if (input.scope !== undefined) {
    await prisma.budget.updateMany({
      where: {
        id: budgetId,
        workspaceId: viewer.workspaceId,
        userId: viewer.userId,
      },
      data: { scope: input.scope },
    });
  }

  const { count } = await prisma.budget.updateMany({
    where: { id: budgetId, workspaceId: viewer.workspaceId, ...writableBy(viewer) },
    data: {
      categoryId: input.categoryId,
      year: input.year,
      month: input.month,
      currency: input.currency,
      amount: input.amount.toFixed(2),
    },
  });

  return count === 1;
}

/** Deletes one budget of this owner; `false` means "already gone or not yours". */
export async function deleteBudget(
  viewer: Viewer,
  budgetId: string,
): Promise<boolean> {
  const { count } = await getPrisma().budget.deleteMany({
    where: { id: budgetId, workspaceId: viewer.workspaceId, ...writableBy(viewer) },
  });

  return count === 1;
}

/**
 * Salary simulation.
 *
 * One options row per workspace, one rate change point per (workspace, month), one work
 * day per (workspace, date): every statement filters on `workspaceId`, and the unique constraints hold
 * those rules at the database level too.
 */

const SALARY_SETTING_SELECT = {
  hoursPerDay: true,
  currency: true,
} as const;

/** Declared structurally, so the mapper does not depend on the generated client type. */
type SalarySettingRow = {
  hoursPerDay: { toString(): string };
  currency: string;
};

function toSalarySettingRecord(row: SalarySettingRow): SalarySettingRecord {
  return {
    // Prisma exposes a numeric type: converting through its string form keeps the value
    // exact and gives the domain a plain decimal.js instance.
    hoursPerDay: new Decimal(row.hoursPerDay.toString()),
    currency: assertCurrency(row.currency),
  };
}

export async function findSalarySetting(
  workspaceId: string,
): Promise<SalarySettingRecord | null> {
  const row = await getPrisma().salarySetting.findUnique({
    where: { workspaceId },
    select: SALARY_SETTING_SELECT,
  });

  return row ? toSalarySettingRecord(row) : null;
}

/**
 * Creates or replaces the owner's simulator options (one row per owner: an upsert).
 * The hourly rate is month-scoped and lives in `SalaryRate`.
 */
export async function upsertSalarySetting(input: {
  workspaceId: string;
  hoursPerDay: Decimal;
  currency: Currency;
}): Promise<void> {
  await getPrisma().salarySetting.upsert({
    where: { workspaceId: input.workspaceId },
    create: {
      workspaceId: input.workspaceId,
      hoursPerDay: input.hoursPerDay.toFixed(2),
      currency: input.currency,
    },
    update: {
      hoursPerDay: input.hoursPerDay.toFixed(2),
      currency: input.currency,
    },
  });
}

const SALARY_RATE_SELECT = { year: true, month: true, hourlyRate: true } as const;

type SalaryRateRow = {
  year: number;
  month: number;
  hourlyRate: { toString(): string };
};

function toSalaryRateRecord(row: SalaryRateRow): SalaryRateRecord {
  return {
    year: row.year,
    month: row.month,
    hourlyRate: new Decimal(row.hourlyRate.toString()),
  };
}

/**
 * Every rate change point of this owner, oldest first.
 *
 * The table is inherently small (one row per raise), so callers resolve a month in
 * memory with `resolveSalaryRate` instead of asking a second question per month.
 */
export async function listSalaryRates(workspaceId: string): Promise<SalaryRateRecord[]> {
  const rows = await getPrisma().salaryRate.findMany({
    where: { workspaceId },
    orderBy: [{ year: "asc" }, { month: "asc" }],
    select: SALARY_RATE_SELECT,
  });

  return rows.map(toSalaryRateRecord);
}

/**
 * Writes the rate for one month. The unique (owner, year, month) makes it an upsert:
 * saving the same month again corrects its change point instead of piling rows up.
 */
export async function upsertSalaryRate(input: {
  workspaceId: string;
  year: number;
  month: number;
  hourlyRate: Decimal;
}): Promise<void> {
  await getPrisma().salaryRate.upsert({
    where: {
      workspaceId_year_month: {
        workspaceId: input.workspaceId,
        year: input.year,
        month: input.month,
      },
    },
    create: {
      workspaceId: input.workspaceId,
      year: input.year,
      month: input.month,
      hourlyRate: input.hourlyRate.toFixed(2),
    },
    update: { hourlyRate: input.hourlyRate.toFixed(2) },
  });
}

const WORK_DAY_SELECT = { date: true, status: true, hours: true } as const;

type WorkDayRow = {
  date: Date;
  status: string;
  hours: { toString(): string };
};

function toWorkDayRecord(row: WorkDayRow): WorkDayRecord {
  return {
    date: row.date,
    status: row.status as WorkDayStatus,
    hours: new Decimal(row.hours.toString()),
  };
}

/** The work days of a window; the upper bound is exclusive, like every month window. */
export async function listWorkDays(
  workspaceId: string,
  window: { from: Date; to: Date },
): Promise<WorkDayRecord[]> {
  const rows = await getPrisma().workDay.findMany({
    where: { workspaceId, date: { gte: window.from, lt: window.to } },
    orderBy: { date: "asc" },
    select: WORK_DAY_SELECT,
  });

  return rows.map(toWorkDayRecord);
}

export async function findWorkDay(
  workspaceId: string,
  date: Date,
): Promise<WorkDayRecord | null> {
  const row = await getPrisma().workDay.findUnique({
    where: { workspaceId_date: { workspaceId, date } },
    select: WORK_DAY_SELECT,
  });

  return row ? toWorkDayRecord(row) : null;
}

export async function createWorkDay(input: {
  workspaceId: string;
  date: Date;
  status: WorkDayStatus;
  hours: Decimal;
}): Promise<{ id: string }> {
  return getPrisma().workDay.create({
    data: {
      workspaceId: input.workspaceId,
      date: input.date,
      status: input.status,
      hours: input.hours.toFixed(2),
    },
    select: { id: true },
  });
}

/** Partial write by design: the cycle changes the status, an adjustment the hours. */
export async function updateWorkDay(
  workspaceId: string,
  date: Date,
  input: { status?: WorkDayStatus; hours?: Decimal },
): Promise<boolean> {
  const { count } = await getPrisma().workDay.updateMany({
    where: { workspaceId, date },
    data: {
      ...(input.status ? { status: input.status } : {}),
      ...(input.hours ? { hours: input.hours.toFixed(2) } : {}),
    },
  });

  return count === 1;
}

/** `false` means "already gone or not yours". */
export async function deleteWorkDay(workspaceId: string, date: Date): Promise<boolean> {
  const { count } = await getPrisma().workDay.deleteMany({ where: { workspaceId, date } });

  return count === 1;
}

/**
 * Recurring forecasts.
 *
 * Definitions describe series; occurrences are their materialised months. Every
 * statement filters on `workspaceId`, and the unique constraints hold the invariants at the
 * database level too: one occurrence per (definition, date), one transaction per
 * confirmation.
 */

const RECURRING_ENTRY_SELECT = {
  id: true,
  accountId: true,
  account: { select: { name: true } },
  categoryId: true,
  category: { select: { name: true } },
  type: true,
  label: true,
  amount: true,
  frequency: true,
  startDate: true,
  endDate: true,
} as const;

/** Declared structurally, so the mapper does not depend on the generated client type. */
type RecurringEntryRow = {
  id: string;
  accountId: string;
  account: { name: string };
  categoryId: string | null;
  category: { name: string } | null;
  type: string;
  label: string;
  amount: { toString(): string };
  frequency: string;
  startDate: Date;
  endDate: Date | null;
};

function toRecurringEntryRecord(row: RecurringEntryRow): RecurringEntryRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    accountName: row.account.name,
    categoryId: row.categoryId,
    categoryName: row.category?.name ?? null,
    type: row.type as ForecastType,
    label: row.label,
    // Prisma exposes a numeric type: converting through its string form keeps the
    // value exact and gives the domain a plain decimal.js instance.
    amount: new Decimal(row.amount.toString()),
    frequency: row.frequency as RecurrenceFrequency,
    startDate: row.startDate,
    endDate: row.endDate,
  };
}

/** All the owner's definitions, oldest first, so the list reads like a register. */
export async function listRecurringEntries(workspaceId: string): Promise<RecurringEntryRecord[]> {
  const rows = await getPrisma().recurringEntry.findMany({
    where: { workspaceId },
    orderBy: [{ createdAt: "asc" }],
    select: RECURRING_ENTRY_SELECT,
  });

  return rows.map(toRecurringEntryRecord);
}

/** One definition, scoped to its owner; `null` covers foreign and deleted alike. */
export async function findRecurringEntry(
  workspaceId: string,
  entryId: string,
): Promise<RecurringEntryRecord | null> {
  const row = await getPrisma().recurringEntry.findFirst({
    where: { id: entryId, workspaceId },
    select: RECURRING_ENTRY_SELECT,
  });

  return row ? toRecurringEntryRecord(row) : null;
}

export async function createRecurringEntry(input: {
  workspaceId: string;
  accountId: string;
  categoryId: string | null;
  type: ForecastType;
  label: string;
  amount: Decimal;
  frequency: RecurrenceFrequency;
  startDate: Date;
  endDate: Date | null;
}): Promise<{ id: string }> {
  return getPrisma().recurringEntry.create({
    data: {
      workspaceId: input.workspaceId,
      accountId: input.accountId,
      categoryId: input.categoryId,
      type: input.type,
      label: input.label,
      amount: input.amount.toFixed(2),
      frequency: input.frequency,
      startDate: input.startDate,
      endDate: input.endDate,
    },
    select: { id: true },
  });
}

/**
 * Replaces the editable fields of one definition; `false` means "gone or not yours".
 *
 * Existing occurrences are untouched here: the action deletes the *pending* ones when
 * the cadence or the start date moves, so they are re-materialised on the new rule at
 * the next month opening. Decided ones are history and make the action refuse the change.
 */
export async function updateRecurringEntry(
  workspaceId: string,
  entryId: string,
  input: {
    accountId: string;
    categoryId: string | null;
    type: ForecastType;
    label: string;
    amount: Decimal;
    frequency: RecurrenceFrequency;
    startDate: Date;
    endDate: Date | null;
  },
): Promise<boolean> {
  const { count } = await getPrisma().recurringEntry.updateMany({
    where: { id: entryId, workspaceId },
    data: {
      accountId: input.accountId,
      categoryId: input.categoryId,
      type: input.type,
      label: input.label,
      amount: input.amount.toFixed(2),
      frequency: input.frequency,
      startDate: input.startDate,
      endDate: input.endDate,
    },
  });

  return count === 1;
}

/**
 * Deletes the still-pending occurrences of one definition.
 *
 * Called when a series' cadence or start date changes: the pending rows were computed
 * on the old rule, and `ensureRecurringOccurrences` rebuilds them (idempotently, and
 * only for months that are opened afterwards) on the new one. Decided occurrences are
 * deliberately left alone — their dates are an audit trail, which is also why the
 * action refuses the change once one exists.
 */
export async function deletePendingOccurrences(
  workspaceId: string,
  recurringId: string,
): Promise<number> {
  const { count } = await getPrisma().recurringOccurrence.deleteMany({
    where: { workspaceId, recurringId, status: "PENDING" },
  });

  return count;
}

/**
 * How many occurrences of this definition already carry a decision.
 *
 * Deleting a definition is refused while one exists: a skipped or dismissed
 * occurrence is an audit trail, and a confirmation holds the only link to its
 * transaction. Stopping a series is `endDate`'s job, not deletion's.
 */
export async function countDecidedOccurrences(
  workspaceId: string,
  recurringId: string,
): Promise<number> {
  return getPrisma().recurringOccurrence.count({
    where: { workspaceId, recurringId, status: { not: "PENDING" } },
  });
}

/**
 * Deletes one definition. Its *pending* occurrences go with it — they are its own
 * future — while decided ones are protected by `countDecidedOccurrences`.
 * `false` means "already gone or not yours".
 */
export async function deleteRecurringEntry(
  workspaceId: string,
  entryId: string,
): Promise<boolean> {
  const { count } = await getPrisma().recurringEntry.deleteMany({
    where: { id: entryId, workspaceId },
  });

  return count === 1;
}

/**
 * Materialises the month's occurrences for every definition, idempotently.
 *
 * `skipDuplicates` against the unique (recurringId, date) does the whole job: opening
 * the same month twice creates nothing the second time, and a decided occurrence —
 * which still holds its row — is never reset to pending. The dates come from the pure
 * domain (`plannedOccurrences`), not from this layer.
 */
export async function ensureRecurringOccurrences(
  workspaceId: string,
  year: number,
  month: number,
): Promise<void> {
  const entries = await listRecurringEntries(workspaceId);
  const planned = plannedOccurrences(entries, year, month);

  if (planned.length === 0) {
    return;
  }

  await getPrisma().recurringOccurrence.createMany({
    data: planned.map((occurrence) => ({
      workspaceId,
      recurringId: occurrence.recurringId,
      date: occurrence.date,
    })),
    skipDuplicates: true,
  });
}

const RECURRING_OCCURRENCE_SELECT = {
  id: true,
  recurringId: true,
  date: true,
  status: true,
  transactionId: true,
  decidedAt: true,
} as const;

type RecurringOccurrenceRow = {
  id: string;
  recurringId: string;
  date: Date;
  status: string;
  transactionId: string | null;
  decidedAt: Date | null;
};

function toRecurringOccurrenceRecord(
  row: RecurringOccurrenceRow,
): RecurringOccurrenceRecord {
  return {
    id: row.id,
    recurringId: row.recurringId,
    date: row.date,
    status: row.status as RecurringOccurrenceStatus,
    transactionId: row.transactionId,
    decidedAt: row.decidedAt,
  };
}

/** The occurrences of a window, earliest first; the upper bound is exclusive. */
export async function listRecurringOccurrences(
  workspaceId: string,
  window: { from: Date; to: Date },
): Promise<RecurringOccurrenceRecord[]> {
  const rows = await getPrisma().recurringOccurrence.findMany({
    where: { workspaceId, date: { gte: window.from, lt: window.to } },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }],
    select: RECURRING_OCCURRENCE_SELECT,
  });

  return rows.map(toRecurringOccurrenceRecord);
}

/** One occurrence, scoped to its owner. */
export async function findRecurringOccurrence(
  workspaceId: string,
  occurrenceId: string,
): Promise<RecurringOccurrenceRecord | null> {
  const row = await getPrisma().recurringOccurrence.findFirst({
    where: { id: occurrenceId, workspaceId },
    select: RECURRING_OCCURRENCE_SELECT,
  });

  return row ? toRecurringOccurrenceRecord(row) : null;
}

/**
 * Records the decision on one pending occurrence.
 *
 * The `PENDING` filter belongs in the `where` clause: a decision is terminal, and two
 * crossed requests must not overwrite each other's state — the loser gets `false` and
 * the action reports it instead of pretending. `transactionId` is only ever set by a
 * confirmation.
 */
export async function decideRecurringOccurrence(
  workspaceId: string,
  occurrenceId: string,
  decision: {
    status: Exclude<RecurringOccurrenceStatus, "PENDING">;
    transactionId?: string;
  },
): Promise<boolean> {
  const { count } = await getPrisma().recurringOccurrence.updateMany({
    where: { id: occurrenceId, workspaceId, status: "PENDING" },
    data: {
      status: decision.status,
      transactionId: decision.transactionId ?? null,
      decidedAt: new Date(),
    },
  });

  return count === 1;
}

/**
 * Goals (BP-04).
 *
 * A goal may link to one account, and every statement filters on the owner: a goal can
 * never read — or point at — another owner's account. The balance of a linked account is
 * the signed sum of its transactions, aggregated in the database rather than summed row
 * by row: an account's balance reads its whole history.
 */

const GOAL_SELECT = {
  id: true,
  name: true,
  targetAmount: true,
  currency: true,
  targetDate: true,
  status: true,
  currentAmount: true,
  accountId: true,
  scope: true,
  userId: true,
  account: { select: { name: true, scope: true, userId: true } },
} as const;

/** Declared structurally, so the mapper does not depend on the generated client type. */
type GoalRow = {
  id: string;
  name: string;
  targetAmount: { toString(): string };
  currency: string;
  targetDate: Date;
  status: string;
  currentAmount: { toString(): string } | null;
  accountId: string | null;
  scope: string;
  userId: string | null;
  account: { name: string; scope: string; userId: string | null } | null;
};

function toGoalRecord(row: GoalRow, viewerId: string): GoalRecord {
  const scope = row.scope as RecordScope;
  // A linked account the viewer cannot see stays nameless here: the goal itself may be
  // shared, the account's label is not.
  const accountVisible =
    row.account !== null &&
    canRead({ scope: row.account.scope as RecordScope, userId: row.account.userId }, viewerId);

  return {
    id: row.id,
    name: row.name,
    targetAmount: new Decimal(row.targetAmount.toString()),
    currency: assertCurrency(row.currency),
    targetDate: row.targetDate,
    status: row.status as GoalStatus,
    currentAmount:
      row.currentAmount === null ? null : new Decimal(row.currentAmount.toString()),
    accountId: row.accountId,
    accountName: accountVisible ? row.account!.name : null,
    scope,
    canEdit: canWrite({ scope, userId: row.userId }, viewerId),
    canChangeScope: canChangeScope({ userId: row.userId }, viewerId),
  };
}

/**
 * All the owner's goals, oldest first, so the list reads like a register.
 *
 * The export passes a `status` and a `targetDate` window; filtering in the query rather
 * than after the read is what makes the row bound truthful — a window read and then
 * filtered could return fewer rows than it holds.
 */
export async function listGoals(
  viewer: Viewer,
  options: {
    take?: number;
    status?: GoalStatus;
    /** Inclusive lower bound on the target date. */
    from?: Date;
    /** Exclusive upper bound on the target date. */
    to?: Date;
  } = {},
): Promise<GoalRecord[]> {
  const rows = await getPrisma().goal.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      ...(options.status ? { status: options.status } : {}),
      ...(options.from || options.to
        ? {
            targetDate: {
              ...(options.from ? { gte: options.from } : {}),
              ...(options.to ? { lt: options.to } : {}),
            },
          }
        : {}),
    },
    orderBy: [{ createdAt: "asc" }],
    ...(options.take ? { take: options.take } : {}),
    select: GOAL_SELECT,
  });

  return rows.map((row) => toGoalRecord(row, viewer.userId));
}

/** One goal, scoped to its owner; `null` covers foreign and deleted alike. */
export async function findGoal(viewer: Viewer, goalId: string): Promise<GoalRecord | null> {
  const row = await getPrisma().goal.findFirst({
    where: { id: goalId, workspaceId: viewer.workspaceId, ...visibleTo(viewer) },
    select: GOAL_SELECT,
  });

  return row ? toGoalRecord(row, viewer.userId) : null;
}

export async function createGoal(input: {
  workspaceId: string;
  userId: string;
  scope: RecordScope;
  name: string;
  targetAmount: Decimal;
  currency: Currency;
  targetDate: Date;
  status: GoalStatus;
  currentAmount: Decimal | null;
  accountId: string | null;
}): Promise<{ id: string }> {
  return getPrisma().goal.create({
    data: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      scope: input.scope,
      name: input.name,
      targetAmount: input.targetAmount.toFixed(2),
      currency: input.currency,
      targetDate: input.targetDate,
      status: input.status,
      currentAmount: input.currentAmount === null ? null : input.currentAmount.toFixed(2),
      accountId: input.accountId,
    },
    select: { id: true },
  });
}

/** Replaces the editable fields of one goal; `false` means "gone or not yours". */
export async function updateGoal(
  viewer: Viewer,
  goalId: string,
  input: {
    name: string;
    targetAmount: Decimal;
    currency: Currency;
    targetDate: Date;
    status: GoalStatus;
    currentAmount: Decimal | null;
    accountId: string | null;
    /** Absent means "unchanged"; only the creator actually moves the scope. */
    scope?: RecordScope;
  },
): Promise<boolean> {
  const prisma = getPrisma();

  if (input.scope !== undefined) {
    await prisma.goal.updateMany({
      where: {
        id: goalId,
        workspaceId: viewer.workspaceId,
        userId: viewer.userId,
      },
      data: { scope: input.scope },
    });
  }

  const { count } = await prisma.goal.updateMany({
    where: { id: goalId, workspaceId: viewer.workspaceId, ...writableBy(viewer) },
    data: {
      name: input.name,
      targetAmount: input.targetAmount.toFixed(2),
      currency: input.currency,
      targetDate: input.targetDate,
      status: input.status,
      currentAmount: input.currentAmount === null ? null : input.currentAmount.toFixed(2),
      accountId: input.accountId,
    },
  });

  return count === 1;
}

/** Deletes one goal of this owner; `false` means "already gone or not yours". */
export async function deleteGoal(viewer: Viewer, goalId: string): Promise<boolean> {
  const { count } = await getPrisma().goal.deleteMany({
    where: { id: goalId, workspaceId: viewer.workspaceId, ...writableBy(viewer) },
  });

  return count === 1;
}

/*
 * Goal contributions. A contribution is a log entry, never a ledger transaction: it
 * carries its own date and only moves the goal's manual progress.
 */

const GOAL_CONTRIBUTION_SELECT = {
  id: true,
  goalId: true,
  amount: true,
  date: true,
  note: true,
} as const;

type GoalContributionRow = {
  id: string;
  goalId: string;
  amount: { toString(): string };
  date: Date;
  note: string | null;
};

function toGoalContributionRecord(row: GoalContributionRow): GoalContributionRecord {
  return {
    id: row.id,
    goalId: row.goalId,
    // Prisma exposes a numeric type: converting through its string form keeps the value
    // exact and gives the domain a plain decimal.js instance.
    amount: new Decimal(row.amount.toString()),
    date: row.date,
    note: row.note,
  };
}

/** One goal's contributions, most recent first, bounded by `take`. */
export async function listGoalContributions(
  viewer: Viewer,
  goalId: string,
  options: { take?: number } = {},
): Promise<GoalContributionRecord[]> {
  const rows = await getPrisma().goalContribution.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      goalId,
      goal: visibleTo(viewer),
    },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    ...(options.take ? { take: options.take } : {}),
    select: GOAL_CONTRIBUTION_SELECT,
  });

  return rows.map(toGoalContributionRecord);
}

/**
 * The owner's contributions across every goal, most recent first, bounded by `take`.
 *
 * One read for the goals screen instead of one query per goal; the exact per-goal
 * counters come from `sumGoalContributions`, so a truncated list never falsifies a
 * total — it only bounds what is displayed.
 */
export async function listGoalContributionsForOwner(
  viewer: Viewer,
  options: { take: number },
): Promise<GoalContributionRecord[]> {
  const rows = await getPrisma().goalContribution.findMany({
    where: { workspaceId: viewer.workspaceId, goal: visibleTo(viewer) },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: options.take,
    select: GOAL_CONTRIBUTION_SELECT,
  });

  return rows.map(toGoalContributionRecord);
}

/**
 * The contributions of every goal, summed in the database.
 *
 * One grouped read instead of one per goal, and the count travels with the sum so the
 * screen can say "3 contributions" without a second query. A goal absent from the map
 * has no contribution — `null` downstream, never a zero.
 */
export async function sumGoalContributions(
  viewer: Viewer,
): Promise<Map<string, { count: number; total: Decimal }>> {
  const rows = await getPrisma().goalContribution.groupBy({
    by: ["goalId"],
    where: { workspaceId: viewer.workspaceId, goal: visibleTo(viewer) },
    _count: { _all: true },
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => [
      row.goalId,
      {
        count: row._count._all,
        total: new Decimal(row._sum.amount?.toString() ?? "0"),
      },
    ]),
  );
}

export async function createGoalContribution(input: {
  workspaceId: string;
  /** Creator of the contribution; the household view attributes it to them (M8-03). */
  userId: string;
  goalId: string;
  amount: Decimal;
  date: Date;
  note: string | null;
}): Promise<{ id: string }> {
  return getPrisma().goalContribution.create({
    data: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      goalId: input.goalId,
      amount: input.amount.toFixed(2),
      date: input.date,
      note: input.note,
    },
    select: { id: true },
  });
}

/**
 * The goal a contribution belongs to, and that goal's scope.
 *
 * Read before a deletion: the audit entry must name the scope the contribution was
 * visible under, and the deleted row is gone afterwards.
 */
export async function findGoalContributionContext(
  viewer: Viewer,
  contributionId: string,
): Promise<{ goalId: string; goalScope: RecordScope } | null> {
  const row = await getPrisma().goalContribution.findFirst({
    where: {
      id: contributionId,
      workspaceId: viewer.workspaceId,
      goal: visibleTo(viewer),
    },
    select: { goalId: true, goal: { select: { scope: true } } },
  });

  return row
    ? { goalId: row.goalId, goalScope: row.goal.scope as RecordScope }
    : null;
}

/** Deletes one contribution; `false` means "already gone or not yours". */
export async function deleteGoalContribution(
  viewer: Viewer,
  contributionId: string,
): Promise<boolean> {
  const { count } = await getPrisma().goalContribution.deleteMany({
    where: {
      id: contributionId,
      workspaceId: viewer.workspaceId,
      goal: writableBy(viewer),
    },
  });

  return count === 1;
}

/**
 * The recorded balance of one account: the signed sum of its transactions.
 *
 * The count travels with the sum on purpose — the caller must be able to tell "an
 * account whose movements net to zero" (a real 0,00 €) from "nothing recorded" (an
 * unknown balance), two states the sum alone cannot distinguish.
 */
export async function readAccountBalance(
  viewer: Viewer,
  accountId: string,
): Promise<{ transactionCount: number; balance: Decimal }> {
  const result = await getPrisma().transaction.aggregate({
    where: {
      workspaceId: viewer.workspaceId,
      accountId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
    },
    _count: { _all: true },
    _sum: { amount: true },
  });

  return {
    transactionCount: result._count._all,
    // Prisma types an aggregate as nullable; with no row the sum is zero, and the count
    // is what the caller reads first.
    balance: new Decimal(result._sum.amount?.toString() ?? "0"),
  };
}

/* Household overview (M8-03)                                                    */

/**
 * The month's shared transactions, on shared accounts.
 *
 * `SHARED` is written explicitly, not through `visibleTo`: the household view excludes
 * the viewer's own private rows too, and `READ_ONLY` rows are not household money. The
 * account filter keeps the totals equal to what the ledger shows the other members.
 * Bounded like the chart windows; a cut is reported rather than silently under-summed.
 */
export async function listHouseholdTransactions(
  viewer: Viewer,
  window: { from: Date; to: Date },
): Promise<{ rows: HouseholdTransactionRow[]; truncated: boolean }> {
  const rows = await getPrisma().transaction.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      scope: "SHARED",
      account: { scope: "SHARED" },
      operationDate: { gte: window.from, lt: window.to },
    },
    orderBy: [{ operationDate: "asc" }, { id: "asc" }],
    take: SERIES_ROW_LIMIT + 1,
    select: {
      userId: true,
      type: true,
      amount: true,
      currency: true,
      scope: true,
      account: { select: { scope: true } },
    },
  });
  const truncated = rows.length > SERIES_ROW_LIMIT;

  return {
    rows: (truncated ? rows.slice(0, SERIES_ROW_LIMIT) : rows).map((row) => ({
      userId: row.userId,
      type: row.type as TransactionType,
      amount: new Decimal(row.amount.toString()),
      currency: assertCurrency(row.currency),
      scope: row.scope as RecordScope,
      accountScope: row.account.scope as RecordScope,
    })),
    truncated,
  };
}

/** The month's shared budget envelopes, per category and currency. */
export async function listHouseholdBudgets(
  viewer: Viewer,
  period: { year: number; month: number },
): Promise<HouseholdBudgetRow[]> {
  const rows = await getPrisma().budget.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      scope: "SHARED",
      year: period.year,
      month: period.month,
    },
    orderBy: [{ currency: "asc" }, { category: { name: "asc" } }],
    select: {
      amount: true,
      currency: true,
      scope: true,
      category: { select: { name: true, kind: true } },
    },
  });

  return rows.map((row) => ({
    categoryName: row.category.name,
    categoryKind: row.category.kind as CategoryKind,
    currency: assertCurrency(row.currency),
    amount: new Decimal(row.amount.toString()),
    scope: row.scope as RecordScope,
  }));
}

/** The household's shared goals, with whether their linked account is shared too. */
export async function listHouseholdGoals(
  viewer: Viewer,
): Promise<HouseholdGoalRow[]> {
  const rows = await getPrisma().goal.findMany({
    where: { workspaceId: viewer.workspaceId, scope: "SHARED" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      targetAmount: true,
      currency: true,
      targetDate: true,
      status: true,
      currentAmount: true,
      accountId: true,
      scope: true,
      account: { select: { scope: true } },
    },
  });

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    targetAmount: new Decimal(row.targetAmount.toString()),
    currency: assertCurrency(row.currency),
    targetDate: row.targetDate,
    status: row.status as GoalStatus,
    currentAmount:
      row.currentAmount === null
        ? null
        : new Decimal(row.currentAmount.toString()),
    accountId: row.accountId,
    accountShared: row.account?.scope === "SHARED",
    scope: row.scope as RecordScope,
  }));
}

/**
 * Contributions made to the household's shared goals.
 *
 * A contribution has no scope of its own: it follows its goal, so only contributions
 * whose goal is shared are read. Bounded like the other household reads.
 */
export async function listHouseholdGoalContributions(
  viewer: Viewer,
): Promise<{ rows: HouseholdContributionRow[]; truncated: boolean }> {
  const rows = await getPrisma().goalContribution.findMany({
    where: { workspaceId: viewer.workspaceId, goal: { scope: "SHARED" } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    take: SERIES_ROW_LIMIT + 1,
    select: {
      userId: true,
      goalId: true,
      amount: true,
      goal: { select: { scope: true } },
    },
  });
  const truncated = rows.length > SERIES_ROW_LIMIT;

  return {
    rows: (truncated ? rows.slice(0, SERIES_ROW_LIMIT) : rows).map((row) => ({
      userId: row.userId,
      goalId: row.goalId,
      amount: new Decimal(row.amount.toString()),
      goalScope: row.goal.scope as RecordScope,
    })),
    truncated,
  };
}

/**
 * Recorded balances of shared accounts, summed over shared transactions only.
 *
 * An account absent from the map has nothing recorded among shared rows: its balance
 * is unknown, never zero. A goal linked to an account that is not shared is handled by
 * the caller (unknown progress) and is not queried here.
 */
export async function listHouseholdAccountBalances(
  viewer: Viewer,
  accountIds: readonly string[],
): Promise<Map<string, Decimal>> {
  if (accountIds.length === 0) {
    return new Map();
  }

  const rows = await getPrisma().transaction.groupBy({
    by: ["accountId"],
    where: {
      workspaceId: viewer.workspaceId,
      accountId: { in: [...accountIds] },
      scope: "SHARED",
      account: { scope: "SHARED" },
    },
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => [
      row.accountId,
      new Decimal(row._sum.amount?.toString() ?? "0"),
    ]),
  );
}

/* Budget recommendations (M8-05)                                              */

/**
 * The shared history one recommendation window may read.
 *
 * Same scope rule as the household overview: SHARED transactions on SHARED accounts,
 * categorised income and expenses only. Bounded; a cut is reported so the caller hides
 * the recommendations rather than computing them on a partial history.
 */
export async function listRecommendationHistory(
  viewer: Viewer,
  window: { from: Date; to: Date },
): Promise<{ rows: RecommendationHistoryRow[]; truncated: boolean }> {
  const rows = await getPrisma().transaction.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      scope: "SHARED",
      account: { scope: "SHARED" },
      categoryId: { not: null },
      type: { in: ["INCOME", "EXPENSE"] },
      operationDate: { gte: window.from, lt: window.to },
    },
    orderBy: [{ operationDate: "asc" }, { id: "asc" }],
    take: SERIES_ROW_LIMIT + 1,
    select: {
      categoryId: true,
      type: true,
      amount: true,
      currency: true,
      operationDate: true,
      category: { select: { name: true, kind: true } },
    },
  });
  const truncated = rows.length > SERIES_ROW_LIMIT;

  return {
    rows: (truncated ? rows.slice(0, SERIES_ROW_LIMIT) : rows).map((row) => ({
      categoryId: row.categoryId as string,
      categoryName: row.category?.name ?? "",
      categoryKind: (row.category?.kind ?? "EXPENSE") as CategoryKind,
      type: row.type as TransactionType,
      amount: new Decimal(row.amount.toString()),
      currency: assertCurrency(row.currency),
      operationDate: row.operationDate,
    })),
    truncated,
  };
}

/**
 * Shared-account recurring definitions that may have an occurrence in the target month.
 *
 * Only `SHARED` accounts qualify: a private account's series never enters a household
 * recommendation. The pure generator narrows further with `occurrenceDatesForMonth` and
 * the category/currency match.
 */
export async function listRecommendationRecurring(
  viewer: Viewer,
  target: { year: number; month: number },
): Promise<BudgetRecurringRow[]> {
  const start = new Date(Date.UTC(target.year, target.month - 1, 1));
  const end = new Date(Date.UTC(target.year, target.month, 1));
  const rows = await getPrisma().recurringEntry.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      categoryId: { not: null },
      type: { in: ["INCOME", "EXPENSE"] },
      account: { scope: "SHARED" },
      startDate: { lt: end },
      OR: [{ endDate: null }, { endDate: { gte: start } }],
    },
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
    select: {
      categoryId: true,
      type: true,
      amount: true,
      frequency: true,
      startDate: true,
      endDate: true,
      account: { select: { currency: true } },
    },
  });

  return rows.flatMap((row) =>
    row.categoryId && (row.type === "INCOME" || row.type === "EXPENSE")
      ? [
          {
            categoryId: row.categoryId,
            type: row.type,
            amount: new Decimal(row.amount.toString()),
            currency: assertCurrency(row.account.currency),
            frequency: row.frequency as RecurrenceFrequency,
            startDate: row.startDate,
            endDate: row.endDate,
          },
        ]
      : [],
  );
}

/** The shared envelopes of the target month, oldest first. */
export async function listRecommendationBudgets(
  viewer: Viewer,
  period: { year: number; month: number },
): Promise<RecommendationBudgetRow[]> {
  const rows = await getPrisma().budget.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      scope: "SHARED",
      year: period.year,
      month: period.month,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      userId: true,
      categoryId: true,
      currency: true,
      amount: true,
      createdAt: true,
    },
  });

  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    categoryId: row.categoryId,
    currency: assertCurrency(row.currency),
    amount: new Decimal(row.amount.toString()),
    createdAt: row.createdAt,
  }));
}

/** Thrown inside the decision transaction when the target envelope is no longer writable. */
class BudgetNotWritableError extends Error {
  constructor() {
    super("The recommended budget is no longer writable.");
    this.name = "BudgetNotWritableError";
  }
}

export type RecommendationDecisionResult =
  | { status: "ok"; recommendationId: string }
  | { status: "already" }
  | { status: "budget_not_writable" };

/**
 * Accepts one recommendation (M17-01): the decision row and the envelope change land
 * together, and the envelope snapshot undo needs is saved on the row. The proposal is
 * recomputed and validated by the caller before this runs.
 */
export async function applyBudgetRecommendationDecision(
  viewer: Viewer,
  input: { recommendation: BudgetRecommendation },
): Promise<RecommendationDecisionResult> {
  const recommendation = input.recommendation;
  let recommendationId = "";

  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(tx, viewer, recommendation, {
        status: "ACCEPTED",
        snoozedUntil: null,
      });

      let previousState: Prisma.InputJsonObject;
      if (recommendation.currentBudget) {
        const { count } = await tx.budget.updateMany({
          where: {
            id: recommendation.currentBudget.id,
            workspaceId: viewer.workspaceId,
            ...writableBy(viewer),
          },
          data: { amount: recommendation.proposedAmount.toFixed(2) },
        });
        if (count !== 1) {
          throw new BudgetNotWritableError();
        }
        previousState = {
          budgetId: recommendation.currentBudget.id,
          previousAmount: recommendation.currentBudget.amount.toFixed(2),
        };
      } else {
        const created = await tx.budget.create({
          data: {
            workspaceId: viewer.workspaceId,
            userId: viewer.userId,
            scope: "SHARED",
            categoryId: recommendation.categoryId,
            year: recommendation.targetYear,
            month: recommendation.targetMonth,
            currency: recommendation.currency,
            amount: recommendation.proposedAmount.toFixed(2),
          },
          select: { id: true },
        });
        previousState = { createdBudgetId: created.id };
      }

      await tx.recommendation.update({
        where: { id: recommendationId },
        data: { previousState },
      });
    });

    return { status: "ok", recommendationId };
  } catch (error) {
    if (error instanceof RecommendationAlreadyDecidedError) {
      return { status: "already" };
    }
    if (error instanceof BudgetNotWritableError) {
      return { status: "budget_not_writable" };
    }
    if (isUniqueConstraintError(error)) {
      return { status: "already" };
    }
    throw error;
  }
}

export type SimpleRecommendationDecisionResult =
  | { status: "ok"; recommendationId: string }
  | { status: "already" };

/** Dismisses one recommendation; no budget is touched. */
export async function dismissBudgetRecommendationDecision(
  viewer: Viewer,
  input: { recommendation: BudgetRecommendation },
): Promise<SimpleRecommendationDecisionResult> {
  let recommendationId = "";

  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(tx, viewer, input.recommendation, {
        status: "DISMISSED",
        snoozedUntil: null,
      });
    });
    return { status: "ok", recommendationId };
  } catch (error) {
    if (error instanceof RecommendationAlreadyDecidedError || isUniqueConstraintError(error)) {
      return { status: "already" };
    }
    throw error;
  }
}

/** Defers one recommendation; it re-opens on read once `snoozedUntil` has passed. */
export async function snoozeBudgetRecommendationDecision(
  viewer: Viewer,
  input: { recommendation: BudgetRecommendation; snoozedUntil: Date },
): Promise<SimpleRecommendationDecisionResult> {
  let recommendationId = "";

  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(tx, viewer, input.recommendation, {
        status: "SNOOZED",
        snoozedUntil: input.snoozedUntil,
      });
    });
    return { status: "ok", recommendationId };
  } catch (error) {
    if (error instanceof RecommendationAlreadyDecidedError || isUniqueConstraintError(error)) {
      return { status: "already" };
    }
    throw error;
  }
}

export type UndoRecommendationResult =
  | { status: "ok" }
  | { status: "not_found" }
  | { status: "not_accepted" }
  | { status: "changed" };

/**
 * Undoes an acceptance, strictly (M17-01).
 *
 * It only restores the previous state if the budget still holds exactly what the
 * acceptance wrote: the same amount, the same shared scope for a created envelope, and
 * a row the acting member may still edit. If the budget was edited, deleted or moved
 * since, nothing is touched and `changed` is returned — undo never overwrites a later
 * decision. On success the envelope's previous amount returns (or the created one is
 * deleted) and the recommendation becomes open again.
 */
export async function undoBudgetRecommendationDecision(
  viewer: Viewer,
  recommendationId: string,
): Promise<UndoRecommendationResult> {
  return getPrisma().$transaction(async (tx) => {
    const row = await tx.recommendation.findFirst({
      where: {
        id: recommendationId,
        workspaceId: viewer.workspaceId,
        kind: BUDGET_RECOMMENDATION_KIND,
      },
      select: { id: true, status: true, proposedAction: true, previousState: true },
    });
    if (!row) {
      return { status: "not_found" };
    }
    if (row.status !== "ACCEPTED") {
      return { status: "not_accepted" };
    }

    const action = parseBudgetRecommendationAction(row.proposedAction);
    const previous = parseBudgetRecommendationPreviousState(row.previousState);
    if (!action || !previous) {
      return { status: "changed" };
    }

    const appliedAmount = new Decimal(action.amount).toFixed(2);
    const target = {
      workspaceId: viewer.workspaceId,
      categoryId: action.categoryId,
      year: action.year,
      month: action.month,
      currency: action.currency,
      amount: appliedAmount,
    };

    if ("createdBudgetId" in previous) {
      const { count } = await tx.budget.deleteMany({
        where: { id: previous.createdBudgetId, ...target, scope: "SHARED" },
      });
      if (count !== 1) {
        return { status: "changed" };
      }
    } else {
      const { count } = await tx.budget.updateMany({
        where: { id: previous.budgetId, ...target, ...writableBy(viewer) },
        data: { amount: previous.previousAmount },
      });
      if (count !== 1) {
        return { status: "changed" };
      }
    }

    const { count } = await tx.recommendation.updateMany({
      where: {
        id: row.id,
        workspaceId: viewer.workspaceId,
        status: "ACCEPTED",
      },
      data: { status: "UNDONE", undoneAt: new Date(), userId: viewer.userId },
    });

    return count === 1 ? { status: "ok" } : { status: "not_accepted" };
  });
}

/**
 * The recorded balances of every account that has at least one transaction.
 *
 * One aggregate for the whole owner instead of one query per account. An account with
 * no row here has nothing recorded — its balance is **unknown**, which is not a zero,
 * and the caller must say so rather than treat it as one. `lastOperationDate` travels
 * with the balance so the management screen can say since when the account is silent.
 */
export async function listAccountBalanceTotals(
  viewer: Viewer,
): Promise<
  {
    accountId: string;
    transactionCount: number;
    balance: Decimal;
    lastOperationDate: Date | null;
  }[]
> {
  const rows = await getPrisma().transaction.groupBy({
    by: ["accountId"],
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
    },
    _count: { _all: true },
    _sum: { amount: true },
    _max: { operationDate: true },
  });

  return rows.map((row) => ({
    accountId: row.accountId,
    transactionCount: row._count._all,
    balance: new Decimal(row._sum.amount?.toString() ?? "0"),
    lastOperationDate: row._max.operationDate ?? null,
  }));
}

/**
 * The signed total of each account, optionally restricted to operations dated
 * strictly before a bound.
 *
 * The simulation needs both figures: the all-time balance (what the account holds
 * now) and the opening balance at the start of its projection window. Reading the
 * opening balance from the rows themselves would stop at the read bound; this
 * aggregate stays exact whatever the history's size.
 */
export async function sumTransactionsByAccount(
  viewer: Viewer,
  window: { before?: Date } = {},
): Promise<Map<string, { currency: Currency; transactionCount: number; balance: Decimal }>> {
  const rows = await getPrisma().transaction.groupBy({
    by: ["accountId", "currency"],
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
      ...(window.before ? { operationDate: { lt: window.before } } : {}),
    },
    _count: { _all: true },
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => [
      row.accountId,
      {
        currency: assertCurrency(row.currency),
        transactionCount: row._count._all,
        balance: new Decimal(row._sum.amount?.toString() ?? "0"),
      },
    ]),
  );
}

/**
 * Net expenses of each account over a window, as a positive magnitude.
 *
 * Used to suggest a safety floor: one month of the account's usual spending. A refund
 * (a positive amount on an EXPENSE row) reduces the figure; a negative net expense —
 * more refunds than expenses — reads as zero, because a cushion is not a credit.
 */
export async function sumExpensesByAccount(
  viewer: Viewer,
  window: { from: Date; to: Date },
): Promise<Map<string, Decimal>> {
  const rows = await getPrisma().transaction.groupBy({
    by: ["accountId"],
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
      type: "EXPENSE",
      operationDate: { gte: window.from, lt: window.to },
    },
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => {
      const net = new Decimal(row._sum.amount?.toString() ?? "0").negated();
      return [row.accountId, net.greaterThan(0) ? net : new Decimal(0)];
    }),
  );
}

/**
 * The signed total of every account, per currency, aggregated in the database.
 *
 * Exists because summing in memory meant reading through the table's page bound: past
 * that bound the "total" would quietly stop being the total. A currency absent from the
 * map has no transaction at all — no row, not a zero. `before` restricts the sum to the
 * operations dated strictly earlier, the starting point of a simulated balance.
 */
export async function sumTransactionsByCurrency(
  viewer: Viewer,
  window: { before?: Date } = {},
): Promise<Map<Currency, Decimal>> {
  const rows = await getPrisma().transaction.groupBy({
    by: ["currency"],
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      account: visibleTo(viewer),
      ...(window.before ? { operationDate: { lt: window.before } } : {}),
    },
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => [
      assertCurrency(row.currency),
      new Decimal(row._sum.amount?.toString() ?? "0"),
    ]),
  );
}

/**
 * Candidate rows for the CSV import's duplicate check: the account's existing
 * (date, label, amount) triples and references inside the imported date window.
 *
 * Bounded like a series read: one row more than `take` proves the window was cut, and
 * the import refuses to guess in that case rather than pretend the check ran.
 */
export async function listImportCandidates(input: {
  viewer: Viewer;
  accountId: string;
  from: Date;
  to: Date;
  take: number;
}): Promise<
  {
    rows: { operationDate: Date; label: string; amount: Decimal; externalRef: string | null }[];
    truncated: boolean;
  }
> {
  const rows = await getPrisma().transaction.findMany({
    where: {
      workspaceId: input.viewer.workspaceId,
      ...visibleTo(input.viewer),
      accountId: input.accountId,
      account: visibleTo(input.viewer),
      operationDate: { gte: input.from, lt: input.to },
    },
    orderBy: [{ operationDate: "asc" }],
    take: input.take + 1,
    select: { operationDate: true, label: true, amount: true, externalRef: true },
  });

  const truncated = rows.length > input.take;

  return {
    truncated,
    rows: (truncated ? rows.slice(0, input.take) : rows).map((row) => ({
      operationDate: row.operationDate,
      label: row.label,
      amount: new Decimal(row.amount.toString()),
      externalRef: row.externalRef,
    })),
  };
}

/**
 * Copies the budgets of one month onto another, leaving existing rows alone.
 *
 * `skipDuplicates` against the unique (owner, category, month, currency) is what makes
 * the copy safe to replay and what silently keeps a row the owner already adjusted:
 * only genuinely missing envelopes are created, and the counters say how many.
 */
export async function copyBudgets(viewer: Viewer, input: {
  from: { year: number; month: number };
  to: { year: number; month: number };
}): Promise<{ created: number; skipped: number; hasShared: boolean }> {
  const prisma = getPrisma();
  const source = await prisma.budget.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      ...visibleTo(viewer),
      year: input.from.year,
      month: input.from.month,
    },
    select: { categoryId: true, currency: true, amount: true, scope: true },
  });

  if (source.length === 0) {
    return { created: 0, skipped: 0, hasShared: false };
  }

  const { count } = await prisma.budget.createMany({
    data: source.map((budget) => ({
      workspaceId: viewer.workspaceId,
      userId: viewer.userId,
      scope: budget.scope,
      categoryId: budget.categoryId,
      year: input.to.year,
      month: input.to.month,
      currency: budget.currency,
      amount: budget.amount,
    })),
    skipDuplicates: true,
  });

  return {
    created: count,
    skipped: source.length - count,
    // The audit entry names one scope, never a count that would mix private rows in.
    hasShared: source.some((budget) => budget.scope === "SHARED"),
  };
}

/**
 * Bulk write of imported rows.
 *
 * Amounts arrive as exact decimal strings — the parsing already happened in the import
 * module, and re-rounding here could change a cent. `skipDuplicates` leans on the unique
 * (account, externalRef) so a replayed import skips what it already wrote instead of
 * failing whole; the returned count is what was actually inserted.
 */
export async function createImportedTransactions(
  rows: readonly {
    workspaceId: string;
    userId: string;
    scope: RecordScope;
    accountId: string;
    categoryId: string | null;
    type: TransactionType;
    label: string;
    amount: string;
    currency: Currency;
    operationDate: Date;
    notes: string | null;
    externalRef: string | null;
  }[],
): Promise<number> {
  const { count } = await getPrisma().transaction.createMany({
    data: rows.map((row) => ({ ...row })),
    skipDuplicates: true,
  });

  return count;
}

/**
 * The still-pending occurrences of a window, with their definition's account, direction
 * and magnitude — the input of the projected-balance card. Materialised rows only: a
 * month that was never opened has no pending occurrences to project from.
 */
export async function listPendingOccurrenceAmounts(
  viewer: Viewer,
  window: { from: Date; to: Date },
): Promise<{ accountId: string; type: ForecastType; amount: Decimal }[]> {
  const rows = await getPrisma().recurringOccurrence.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      status: "PENDING",
      date: { gte: window.from, lt: window.to },
      // A projection on an account the viewer cannot see would leak its existence.
      recurring: { account: visibleTo(viewer) },
    },
    select: {
      recurring: { select: { accountId: true, type: true, amount: true } },
    },
  });

  return rows.map((row) => ({
    accountId: row.recurring.accountId,
    type: row.recurring.type as ForecastType,
    amount: new Decimal(row.recurring.amount.toString()),
  }));
}
