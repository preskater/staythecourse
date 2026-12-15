import Decimal from "decimal.js";
import type { Prisma } from "@/generated/prisma/client";
import { isUniqueConstraintError } from "@/lib/actions";
import { getPrisma } from "@/lib/db";
import type { AiCostRecord, AiUsageRecord } from "@/modules/integrations/ai-adapter";
import { parseDateOnly, toDateOnlyString } from "@/lib/dates";
import { assertCurrency, money, type Currency } from "@/lib/money";
import {
  assertAllocationConservation,
  assertAllocationSigns,
  fromCents,
  toCents,
} from "./allocation";
import {
  fromCostDimensionColumns,
  toCostDimensionColumns,
} from "./dimensions";
import {
  assertExchangeRatePair,
  createExchangeRate,
  createExchangeRateSnapshot,
  parseRateDate,
  RATE_DECIMALS,
  type ExchangeRateInput,
  type ExchangeRateSnapshot,
} from "./exchange";
import {
  assertCostEntryEditable,
  CostEntryNotFoundError,
  fromStoredActuality,
  InvalidCostEntryError,
  prepareCostAllocation,
  prepareCostAllocationUpdate,
  toStoredActuality,
  validateCostAllocationShape,
  validateCostAllocationUpdateShape,
  validateCostEntryInput,
  type CostAllocation,
  type CostAllocationInput,
  type CostAllocationUpdateInput,
  type CostEntry,
  type CostEntryInput,
  type CostEntryLedger,
  type CostEntryStatus,
  type CostEntryTotals,
} from "./ledger";
import {
  clampPage,
  EXPLORER_DIMENSIONS,
  EXPLORER_PAGE_SIZE,
  explorerWhere,
  groupColumn,
  type ExplorerEntryRow,
  type ExplorerFilters,
  type ExplorerGroupRow,
  type ExplorerOptions,
} from "./explorer";
import {
  aiBudgetDimension,
  MAX_AI_BUDGETS,
  type AiBudget,
  type AiBudgetDimension,
  type AiBudgetInput,
  type AiBudgetSpend,
} from "./budgets";
import type { OverviewEntryRow, OverviewSourceRow } from "./overview";
import type { Viewer } from "@/modules/identity/scope";
import {
  RecommendationAlreadyDecidedError,
  writeOpenRecommendationDecision,
} from "@/modules/recommendations/repository";
import {
  AI_RECOMMENDATION_KIND,
  AI_RECOMMENDATION_ROW_LIMIT,
  parseAiSpendAction,
  parseAiSpendPreviousState,
  type AiRecommendationScope,
  type AiSpendHistoryRow,
  type AiSpendRecommendation,
} from "./recommendations";
import { costMoney } from "./money";
import {
  createCostSource,
  type CostSourceInput,
  type CostSourceReference,
} from "./source";

/**
 * Exchange-rate snapshot persistence (M9-04).
 *
 * There is no update and no delete, on purpose: a snapshot is the evidence behind a
 * converted figure. Recording a rate again — a correction, or a rate observed later the
 * same day — inserts a new row; rows already referenced by a conversion are untouched,
 * so history never moves. `recordedAt` breaks a tie between two snapshots of one day,
 * and the identifier breaks a tie between two written in the same millisecond.
 *
 * Rates have no live feed here: they are entered through `recordExchangeRate` (a manual
 * entry today, an import when M9-05 lands) and always scoped to a workspace like the
 * rest of the ledger.
 */

export const EXCHANGE_RATE_SELECT = {
  id: true,
  baseCurrency: true,
  quoteCurrency: true,
  rate: true,
  rateDate: true,
  source: true,
  recordedAt: true,
} as const;

const DEFAULT_LIST_SIZE = 100;
const MAX_LIST_SIZE = 500;

/** Declared structurally, so the mapper does not depend on the generated client type. */
export type ExchangeRateRow = {
  id: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: Decimal | string;
  rateDate: Date;
  source: unknown;
  recordedAt: Date;
};

/**
 * Rebuilds a snapshot from a row.
 *
 * The row is re-validated through the domain constructors: a rate of zero, an
 * unsupported currency or a token-shaped source fails loudly here instead of feeding a
 * conversion with a value the application would never have written.
 */
export function toSnapshot(row: ExchangeRateRow): ExchangeRateSnapshot {
  return createExchangeRateSnapshot({
    id: row.id,
    baseCurrency: row.baseCurrency,
    quoteCurrency: row.quoteCurrency,
    rate: new Decimal(row.rate.toString()),
    rateDate: row.rateDate,
    source: row.source as CostSourceInput,
    recordedAt: row.recordedAt,
  });
}

function assertWorkspaceId(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("Invalid exchange rate workspaceId: expected an identifier.");
  }

  return value.trim();
}

export type RecordExchangeRateInput = ExchangeRateInput & {
  /** Resolved from the session's memberships, never from the browser. */
  workspaceId: string;
};

/**
 * Records a rate snapshot and returns it with its identifier.
 *
 * Nothing is rounded on the way in: the rate is written exactly as validated by
 * `createExchangeRate`, and the whole input is rejected before any write if it is
 * invalid.
 */
export async function recordExchangeRate(
  input: RecordExchangeRateInput,
): Promise<ExchangeRateSnapshot> {
  const workspaceId = assertWorkspaceId(input.workspaceId);
  const rate = createExchangeRate(input);

  const row = await getPrisma().exchangeRateSnapshot.create({
    data: {
      workspaceId,
      baseCurrency: rate.baseCurrency,
      quoteCurrency: rate.quoteCurrency,
      rate: rate.rate.toFixed(RATE_DECIMALS),
      rateDate: parseDateOnly(rate.rateDate),
      source: rate.source as unknown as Prisma.InputJsonObject,
      recordedAt: new Date(rate.recordedAt),
    },
    select: EXCHANGE_RATE_SELECT,
  });

  return toSnapshot(row as ExchangeRateRow);
}

/** Owner-scoped lookup by identifier: an identifier from a URL is never trusted. */
export async function findExchangeRateSnapshotById(
  workspaceId: string,
  id: string,
): Promise<ExchangeRateSnapshot | null> {
  const row = await getPrisma().exchangeRateSnapshot.findFirst({
    where: { id, workspaceId: assertWorkspaceId(workspaceId) },
    select: EXCHANGE_RATE_SELECT,
  });

  return row ? toSnapshot(row as ExchangeRateRow) : null;
}

export type ExchangeRateQuery = {
  baseCurrency: string;
  quoteCurrency: string;
  /**
   * Calendar day of the amount being normalised (`YYYY-MM-DD`, or a `Date` read in UTC).
   * The latest snapshot dated on or before it is used; omit for the latest known.
   */
  asOf?: Date | string;
};

/**
 * The rate in force for one pair, for one day.
 *
 * Resolution is deterministic: the most recent `rateDate` wins, then the most recently
 * recorded snapshot of that day, then the highest identifier. A day before the first
 * snapshot of the pair has **no** rate — the caller keeps the amount unknown rather
 * than converting it with a later rate.
 */
export async function findExchangeRateSnapshot(
  workspaceId: string,
  query: ExchangeRateQuery,
): Promise<ExchangeRateSnapshot | null> {
  const { baseCurrency, quoteCurrency } = assertExchangeRatePair(
    query.baseCurrency,
    query.quoteCurrency,
  );
  const asOf =
    query.asOf === undefined ? null : parseDateOnly(parseRateDate(query.asOf));

  const row = await getPrisma().exchangeRateSnapshot.findFirst({
    where: {
      workspaceId: assertWorkspaceId(workspaceId),
      baseCurrency,
      quoteCurrency,
      ...(asOf ? { rateDate: { lte: asOf } } : {}),
    },
    orderBy: [{ rateDate: "desc" }, { recordedAt: "desc" }, { id: "desc" }],
    select: EXCHANGE_RATE_SELECT,
  });

  return row ? toSnapshot(row as ExchangeRateRow) : null;
}

export type ExchangeRateListOptions = {
  /** Restrict the list to one pair; both currency codes are required together. */
  pair?: { baseCurrency: string; quoteCurrency: string };
  /** Newest first, between 1 and `MAX_LIST_SIZE` (100 by default). */
  take?: number;
};

/** The workspace's snapshots, newest first — the history a converted figure came from. */
export async function listExchangeRates(
  workspaceId: string,
  options: ExchangeRateListOptions = {},
): Promise<ExchangeRateSnapshot[]> {
  const pair = options.pair
    ? assertExchangeRatePair(
        options.pair.baseCurrency,
        options.pair.quoteCurrency,
      )
    : null;
  const take = Math.min(
    Math.max(Math.trunc(options.take ?? DEFAULT_LIST_SIZE), 1),
    MAX_LIST_SIZE,
  );

  const rows = await getPrisma().exchangeRateSnapshot.findMany({
    where: {
      workspaceId: assertWorkspaceId(workspaceId),
      ...(pair ?? {}),
    },
    orderBy: [{ rateDate: "desc" }, { recordedAt: "desc" }, { id: "desc" }],
    take,
    select: EXCHANGE_RATE_SELECT,
  });

  return rows.map((row) => toSnapshot(row as ExchangeRateRow));
}

/**
 * Cost ledger persistence (M9-02).
 *
 * Every function is workspace-scoped. `CostAllocation` is a child table with no
 * `workspaceId` of its own (see `docs/architecture/workspace-scoping.md`): it is
 * reachable only through its entry, so a foreign entry identifier reads as "not
 * found" and a foreign allocation can never be written.
 *
 * Writes that change an entry lock its row (`SELECT ... FOR UPDATE`) before
 * re-reading the status. A finalization and an allocation therefore cannot
 * interleave: once the entry is FINALIZED, every later write sees it and refuses.
 */

export type CostEntryFilters = {
  status?: CostEntryStatus;
  /** Entries whose period overlaps `[from, to]`, bounds included. */
  from?: Date | string;
  to?: Date | string;
  projectId?: string;
  clientId?: string;
  repository?: string;
  take?: number;
};

export const COST_ENTRY_PAGE_SIZE = 200;
const MAX_COST_ENTRY_PAGE_SIZE = 500;

type CostEntryRow = {
  id: string;
  workspaceId: string;
  amount: Decimal.Value;
  currency: string;
  actuality: string;
  sourceKind: string;
  sourceProvider: string | null;
  sourceExternalId: string | null;
  sourceImportId: string | null;
  sourceRowNumber: number | null;
  sourceEnteredBy: string | null;
  sourceCapturedAt: Date;
  periodStart: Date;
  periodEnd: Date;
  notes: string | null;
  projectId: string | null;
  clientId: string | null;
  repository: string | null;
  developerId: string | null;
  agentId: string | null;
  issueId: string | null;
  pullRequestId: string | null;
  environment: string | null;
  tags: string[];
  status: string;
  finalizedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type CostAllocationRow = {
  id: string;
  entryId: string;
  amount: Decimal.Value;
  projectId: string | null;
  clientId: string | null;
  repository: string | null;
  developerId: string | null;
  agentId: string | null;
  issueId: string | null;
  pullRequestId: string | null;
  environment: string | null;
  tags: string[];
  policyVersionId?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type AmountRow = { amount: Decimal.Value };

const COST_ENTRY_SELECT = {
  id: true,
  workspaceId: true,
  amount: true,
  currency: true,
  actuality: true,
  sourceKind: true,
  sourceProvider: true,
  sourceExternalId: true,
  sourceImportId: true,
  sourceRowNumber: true,
  sourceEnteredBy: true,
  sourceCapturedAt: true,
  periodStart: true,
  periodEnd: true,
  notes: true,
  projectId: true,
  clientId: true,
  repository: true,
  developerId: true,
  agentId: true,
  issueId: true,
  pullRequestId: true,
  environment: true,
  tags: true,
  status: true,
  finalizedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

const COST_ENTRY_MONEY_SELECT = {
  id: true,
  amount: true,
  currency: true,
  status: true,
} as const;

const COST_ALLOCATION_SELECT = {
  id: true,
  entryId: true,
  amount: true,
  projectId: true,
  clientId: true,
  repository: true,
  developerId: true,
  agentId: true,
  issueId: true,
  pullRequestId: true,
  environment: true,
  tags: true,
  policyVersionId: true,
  createdAt: true,
  updatedAt: true,
} as const;

export function toStatus(value: string): CostEntryStatus {
  if (value !== "DRAFT" && value !== "FINALIZED") {
    throw new Error("Unknown stored cost entry status.");
  }

  return value;
}

function sourceFromRow(row: CostEntryRow): CostSourceReference {
  const capturedAt = row.sourceCapturedAt;

  switch (row.sourceKind) {
    case "PROVIDER":
      if (!row.sourceProvider || !row.sourceExternalId) {
        throw new Error("Stored cost source is incomplete.");
      }

      return createCostSource({
        kind: "provider",
        provider: row.sourceProvider,
        externalId: row.sourceExternalId,
        capturedAt,
      });
    case "IMPORT":
      if (!row.sourceImportId || row.sourceRowNumber === null) {
        throw new Error("Stored cost source is incomplete.");
      }

      return createCostSource({
        kind: "import",
        importId: row.sourceImportId,
        rowNumber: row.sourceRowNumber,
        capturedAt,
      });
    case "MANUAL":
      if (!row.sourceEnteredBy) {
        throw new Error("Stored cost source is incomplete.");
      }

      return createCostSource({
        kind: "manual",
        enteredBy: row.sourceEnteredBy,
        capturedAt,
      });
    default:
      throw new Error("Unknown stored cost source kind.");
  }
}

function sourceColumns(source: CostSourceReference) {
  const capturedAt = new Date(source.capturedAt);

  switch (source.kind) {
    case "provider":
      return {
        sourceKind: "PROVIDER" as const,
        sourceProvider: source.provider,
        sourceExternalId: source.externalId,
        sourceImportId: null,
        sourceRowNumber: null,
        sourceEnteredBy: null,
        sourceCapturedAt: capturedAt,
      };
    case "import":
      return {
        sourceKind: "IMPORT" as const,
        sourceProvider: null,
        sourceExternalId: null,
        sourceImportId: source.importId,
        sourceRowNumber: source.rowNumber,
        sourceEnteredBy: null,
        sourceCapturedAt: capturedAt,
      };
    case "manual":
      return {
        sourceKind: "MANUAL" as const,
        sourceProvider: null,
        sourceExternalId: null,
        sourceImportId: null,
        sourceRowNumber: null,
        sourceEnteredBy: source.enteredBy,
        sourceCapturedAt: capturedAt,
      };
  }
}

function toCostEntry(row: CostEntryRow): CostEntry {
  return {
    id: row.id,
    amount: costMoney(row.amount, row.currency),
    actuality: fromStoredActuality(row.actuality),
    source: sourceFromRow(row),
    periodStart: toDateOnlyString(row.periodStart),
    periodEnd: toDateOnlyString(row.periodEnd),
    notes: row.notes,
    dimensions: fromCostDimensionColumns(row),
    status: toStatus(row.status),
    finalizedAt: row.finalizedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toCostAllocation(row: CostAllocationRow, currency: Currency): CostAllocation {
  return {
    id: row.id,
    entryId: row.entryId,
    amount: costMoney(row.amount, currency),
    dimensions: fromCostDimensionColumns(row),
    policyVersionId: row.policyVersionId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function entryData(validated: ReturnType<typeof validateCostEntryInput>) {
  return {
    amount: validated.amount.amount.toFixed(2),
    currency: validated.amount.currency,
    actuality: toStoredActuality(validated.actuality),
    ...sourceColumns(validated.source),
    periodStart: parseDateOnly(validated.periodStart),
    periodEnd: parseDateOnly(validated.periodEnd),
    notes: validated.notes,
    ...toCostDimensionColumns(validated.dimensions),
  };
}

function allocationData(
  validated: ReturnType<typeof prepareCostAllocation>,
  entryId: string,
) {
  return {
    entryId,
    amount: validated.amount.amount.toFixed(2),
    ...toCostDimensionColumns(validated.dimensions),
  };
}

function assertRowsConserve(entryAmount: Decimal.Value, rows: readonly AmountRow[]): void {
  const totalCents = toCents(new Decimal(entryAmount.toString()));
  const allocated = rows.map((row) => toCents(new Decimal(row.amount.toString())));

  assertAllocationSigns(totalCents, allocated);
  assertAllocationConservation(
    totalCents,
    allocated.reduce((sum, cents) => sum + cents, BigInt(0)),
  );
}

function totalsOf(entry: CostEntry, allocations: readonly CostAllocation[]): CostEntryTotals {
  const totalCents = toCents(entry.amount.amount);
  const allocatedCents = allocations.map((allocation) =>
    toCents(allocation.amount.amount),
  );

  assertAllocationSigns(totalCents, allocatedCents);
  const summary = assertAllocationConservation(
    totalCents,
    allocatedCents.reduce((sum, cents) => sum + cents, BigInt(0)),
  );

  return {
    total: entry.amount,
    allocated: money(fromCents(summary.allocatedCents), entry.amount.currency),
    unallocated: money(fromCents(summary.unallocatedCents), entry.amount.currency),
  };
}

function toFilterDate(value: Date | string): Date {
  return value instanceof Date ? value : parseDateOnly(value);
}

function allocationOrderBy() {
  return [{ createdAt: "asc" as const }, { id: "asc" as const }];
}

export async function findEntryMoney(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  entryId: string,
): Promise<{ id: string; amount: Decimal.Value; currency: string; status: string } | null> {
  const row = await tx.costEntry.findFirst({
    where: { id: entryId, workspaceId },
    select: COST_ENTRY_MONEY_SELECT,
  });

  return (row as { id: string; amount: Decimal.Value; currency: string; status: string } | null);
}

export async function lockEntry(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  entryId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "CostEntry" WHERE "id" = ${entryId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
}

export async function listCostEntries(
  workspaceId: string,
  filters: CostEntryFilters = {},
): Promise<CostEntry[]> {
  const take = Math.min(
    Math.max(filters.take ?? COST_ENTRY_PAGE_SIZE, 1),
    MAX_COST_ENTRY_PAGE_SIZE,
  );
  const rows = (await getPrisma().costEntry.findMany({
    where: {
      workspaceId,
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.projectId ? { projectId: filters.projectId } : {}),
      ...(filters.clientId ? { clientId: filters.clientId } : {}),
      ...(filters.repository ? { repository: filters.repository } : {}),
      ...(filters.to ? { periodStart: { lte: toFilterDate(filters.to) } } : {}),
      ...(filters.from ? { periodEnd: { gte: toFilterDate(filters.from) } } : {}),
    },
    orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    take,
    select: COST_ENTRY_SELECT,
  })) as CostEntryRow[];

  return rows.map(toCostEntry);
}

export async function findCostEntry(
  workspaceId: string,
  entryId: string,
): Promise<CostEntry | null> {
  const row = (await getPrisma().costEntry.findFirst({
    where: { id: entryId, workspaceId },
    select: COST_ENTRY_SELECT,
  })) as CostEntryRow | null;

  return row ? toCostEntry(row) : null;
}

export async function createCostEntry(
  workspaceId: string,
  input: CostEntryInput,
): Promise<CostEntry> {
  const validated = validateCostEntryInput(input);
  const row = (await getPrisma().costEntry.create({
    data: { workspaceId, ...entryData(validated) },
    select: COST_ENTRY_SELECT,
  })) as CostEntryRow;

  return toCostEntry(row);
}

/**
 * Replaces a draft entry. Returns `false` when the entry is not in this workspace;
 * throws `FinalizedCostEntryError` when it is already finalized.
 */
export async function updateCostEntry(
  workspaceId: string,
  entryId: string,
  input: CostEntryInput,
): Promise<boolean> {
  const validated = validateCostEntryInput(input);

  return getPrisma().$transaction(async (tx) => {
    const found = await findEntryMoney(tx, workspaceId, entryId);

    if (!found) {
      return false;
    }

    assertCostEntryEditable(toStatus(found.status));
    await lockEntry(tx, workspaceId, entryId);

    const current = await findEntryMoney(tx, workspaceId, entryId);

    if (!current) {
      return false;
    }

    assertCostEntryEditable(toStatus(current.status));

    const allocations = (await tx.costAllocation.findMany({
      where: { entryId },
      select: { amount: true },
    })) as AmountRow[];

    if (
      allocations.length > 0 &&
      validated.amount.currency !== current.currency
    ) {
      throw new InvalidCostEntryError(
        "currency",
        "cannot change the currency of an entry that already has allocations",
      );
    }

    assertRowsConserve(validated.amount.amount, allocations);

    const { count } = await tx.costEntry.updateMany({
      where: { id: entryId, workspaceId, status: "DRAFT" },
      data: entryData(validated),
    });

    return count === 1;
  });
}

/** Deletes a draft entry and, by cascade, its allocations. */
export async function deleteCostEntry(
  workspaceId: string,
  entryId: string,
): Promise<boolean> {
  return getPrisma().$transaction(async (tx) => {
    const found = await findEntryMoney(tx, workspaceId, entryId);

    if (!found) {
      return false;
    }

    assertCostEntryEditable(toStatus(found.status));
    await lockEntry(tx, workspaceId, entryId);

    const current = await findEntryMoney(tx, workspaceId, entryId);

    if (!current) {
      return false;
    }

    assertCostEntryEditable(toStatus(current.status));

    const { count } = await tx.costEntry.deleteMany({
      where: { id: entryId, workspaceId },
    });

    return count === 1;
  });
}

/**
 * Locks the entry and its allocations. Already finalized is a success: the
 * operation is idempotent, and no row changes on the second call.
 */
export async function finalizeCostEntry(
  workspaceId: string,
  entryId: string,
): Promise<boolean> {
  return getPrisma().$transaction(async (tx) => {
    const found = await findEntryMoney(tx, workspaceId, entryId);

    if (!found) {
      return false;
    }

    if (toStatus(found.status) === "FINALIZED") {
      return true;
    }

    await lockEntry(tx, workspaceId, entryId);

    const current = await findEntryMoney(tx, workspaceId, entryId);

    if (!current) {
      return false;
    }

    if (toStatus(current.status) === "FINALIZED") {
      return true;
    }

    const allocations = (await tx.costAllocation.findMany({
      where: { entryId },
      select: { amount: true },
    })) as AmountRow[];
    assertRowsConserve(current.amount, allocations);

    const { count } = await tx.costEntry.updateMany({
      where: { id: entryId, workspaceId, status: "DRAFT" },
      data: { status: "FINALIZED", finalizedAt: new Date() },
    });

    if (count === 1) {
      return true;
    }

    const after = await findEntryMoney(tx, workspaceId, entryId);
    return after !== null && toStatus(after.status) === "FINALIZED";
  });
}

/**
 * Lists one entry's allocations. `null` means the entry is not in this workspace,
 * which is distinct from an entry that simply has no allocation.
 */
export async function listCostAllocations(
  workspaceId: string,
  entryId: string,
): Promise<CostAllocation[] | null> {
  const entry = await findCostEntry(workspaceId, entryId);

  if (!entry) {
    return null;
  }

  const rows = (await getPrisma().costAllocation.findMany({
    where: { entryId },
    orderBy: allocationOrderBy(),
    select: COST_ALLOCATION_SELECT,
  })) as CostAllocationRow[];

  return rows.map((row) => toCostAllocation(row, entry.amount.currency));
}

/** The entry, its allocations and the derived total / allocated / unallocated split. */
export async function getCostEntryLedger(
  workspaceId: string,
  entryId: string,
): Promise<CostEntryLedger | null> {
  const entry = await findCostEntry(workspaceId, entryId);

  if (!entry) {
    return null;
  }

  const rows = (await getPrisma().costAllocation.findMany({
    where: { entryId },
    orderBy: allocationOrderBy(),
    select: COST_ALLOCATION_SELECT,
  })) as CostAllocationRow[];
  const allocations = rows.map((row) => toCostAllocation(row, entry.amount.currency));

  return { entry, allocations, totals: totalsOf(entry, allocations) };
}

/**
 * Adds one allocation. A foreign entry identifier throws rather than creating an
 * orphan, and a finalized entry refuses every new allocation.
 */
export async function createCostAllocation(
  workspaceId: string,
  input: CostAllocationInput,
): Promise<CostAllocation> {
  const shape = validateCostAllocationShape(input);

  return getPrisma().$transaction(async (tx) => {
    const found = await findEntryMoney(tx, workspaceId, shape.entryId);

    if (!found) {
      throw new CostEntryNotFoundError();
    }

    assertCostEntryEditable(toStatus(found.status));
    await lockEntry(tx, workspaceId, shape.entryId);

    const current = await findEntryMoney(tx, workspaceId, shape.entryId);

    if (!current) {
      throw new CostEntryNotFoundError();
    }

    assertCostEntryEditable(toStatus(current.status));

    const validated = prepareCostAllocation(input, current.currency);
    const existing = (await tx.costAllocation.findMany({
      where: { entryId: shape.entryId },
      select: { amount: true },
    })) as AmountRow[];

    assertRowsConserve(current.amount, [
      ...existing,
      { amount: validated.amount.amount },
    ]);

    const row = (await tx.costAllocation.create({
      data: allocationData(validated, shape.entryId),
      select: COST_ALLOCATION_SELECT,
    })) as CostAllocationRow;

    return toCostAllocation(row, current.currency as Currency);
  });
}

/** Replaces an allocation's amount and dimensions; `false` means not found here. */
export async function updateCostAllocation(
  workspaceId: string,
  allocationId: string,
  input: CostAllocationUpdateInput,
): Promise<boolean> {
  validateCostAllocationUpdateShape(input);

  return getPrisma().$transaction(async (tx) => {
    const found = (await tx.costAllocation.findFirst({
      where: { id: allocationId, entry: { workspaceId } },
      select: { id: true, entryId: true },
    })) as { id: string; entryId: string } | null;

    if (!found) {
      return false;
    }

    const entry = await findEntryMoney(tx, workspaceId, found.entryId);

    if (!entry) {
      return false;
    }

    assertCostEntryEditable(toStatus(entry.status));
    await lockEntry(tx, workspaceId, found.entryId);

    const current = (await tx.costAllocation.findFirst({
      where: { id: allocationId, entry: { workspaceId } },
      select: { id: true, entryId: true },
    })) as { id: string; entryId: string } | null;

    if (!current) {
      return false;
    }

    const currentEntry = await findEntryMoney(tx, workspaceId, current.entryId);

    if (!currentEntry) {
      return false;
    }

    assertCostEntryEditable(toStatus(currentEntry.status));

    const validated = prepareCostAllocationUpdate(input, currentEntry.currency);
    const others = (await tx.costAllocation.findMany({
      where: { entryId: current.entryId, id: { not: allocationId } },
      select: { amount: true },
    })) as AmountRow[];

    assertRowsConserve(currentEntry.amount, [
      ...others,
      { amount: validated.amount.amount },
    ]);

    const { count } = await tx.costAllocation.updateMany({
      where: { id: allocationId },
      data: {
        amount: validated.amount.amount.toFixed(2),
        ...toCostDimensionColumns(validated.dimensions),
      },
    });

    return count === 1;
  });
}

/** Deletes an allocation; `false` means it does not exist in this workspace. */
export async function deleteCostAllocation(
  workspaceId: string,
  allocationId: string,
): Promise<boolean> {
  return getPrisma().$transaction(async (tx) => {
    const found = (await tx.costAllocation.findFirst({
      where: { id: allocationId, entry: { workspaceId } },
      select: { id: true, entryId: true },
    })) as { id: string; entryId: string } | null;

    if (!found) {
      return false;
    }

    const entry = await findEntryMoney(tx, workspaceId, found.entryId);

    if (!entry) {
      return false;
    }

    assertCostEntryEditable(toStatus(entry.status));
    await lockEntry(tx, workspaceId, found.entryId);

    const current = (await tx.costAllocation.findFirst({
      where: { id: allocationId, entry: { workspaceId } },
      select: { id: true, entryId: true },
    })) as { id: string; entryId: string } | null;

    if (!current) {
      return false;
    }

    const currentEntry = await findEntryMoney(tx, workspaceId, current.entryId);

    if (!currentEntry) {
      return false;
    }

    assertCostEntryEditable(toStatus(currentEntry.status));

    const { count } = await tx.costAllocation.deleteMany({
      where: { id: allocationId },
    });

    return count === 1;
  });
}

/* CSV import (M9-05). */

/** The import keys already stored in the workspace, among the given ones. */
export async function findExistingImportKeys(
  workspaceId: string,
  keys: readonly string[],
): Promise<Set<string>> {
  if (keys.length === 0) {
    return new Set();
  }

  const rows = (await getPrisma().costEntry.findMany({
    where: { workspaceId, importKey: { in: [...keys] } },
    select: { importKey: true },
  })) as { importKey: string | null }[];

  return new Set(rows.map((row) => row.importKey).filter((key): key is string => key !== null));
}

/**
 * Inserts imported entries in one statement. The unique `(workspaceId, importKey)`
 * index skips a row another import stored in the meantime; the returned keys say
 * exactly which rows were created.
 */
export async function createImportedCostEntries(
  workspaceId: string,
  rows: readonly { input: CostEntryInput; importKey: string }[],
): Promise<Set<string>> {
  if (rows.length === 0) {
    return new Set();
  }

  const data = rows.map((row) => ({
    workspaceId,
    ...entryData(validateCostEntryInput(row.input)),
    importKey: row.importKey,
  }));
  const created = (await getPrisma().costEntry.createManyAndReturn({
    data,
    skipDuplicates: true,
    select: { importKey: true },
  })) as { importKey: string | null }[];

  return new Set(created.map((row) => row.importKey).filter((key): key is string => key !== null));
}

export type CostImportMappingRecord = {
  source: string;
  delimiter: string;
  hasHeader: boolean;
  columns: Record<string, string>;
  defaultCurrency: string | null;
};

export async function listCostImportMappings(
  workspaceId: string,
): Promise<CostImportMappingRecord[]> {
  const rows = (await getPrisma().costImportMapping.findMany({
    where: { workspaceId },
    orderBy: { source: "asc" },
    select: { source: true, delimiter: true, hasHeader: true, columns: true, defaultCurrency: true },
  })) as (Omit<CostImportMappingRecord, "columns"> & { columns: unknown })[];

  return rows.map((row) => ({
    ...row,
    columns:
      typeof row.columns === "object" && row.columns !== null && !Array.isArray(row.columns)
        ? (row.columns as Record<string, string>)
        : {},
  }));
}

/** Creates or replaces the mapping of one source; `source` is the natural key. */
export async function saveCostImportMapping(
  workspaceId: string,
  mapping: CostImportMappingRecord,
): Promise<void> {
  const data = {
    delimiter: mapping.delimiter,
    hasHeader: mapping.hasHeader,
    columns: mapping.columns,
    defaultCurrency: mapping.defaultCurrency,
  };

  await getPrisma().costImportMapping.upsert({
    where: { workspaceId_source: { workspaceId, source: mapping.source } },
    create: { workspaceId, source: mapping.source, ...data },
    update: data,
  });
}

/**
 * What the AI cost overview (M12-01) reads, workspace-scoped.
 *
 * `entries` are the entries whose period starts in `[start, end)`; an entry is
 * counted in the cycle it starts in, so it never appears in two cycles. `sources`
 * holds the latest capture of each source (kind + provider), over the whole ledger:
 * freshness is about the source, not about this cycle.
 *
 * ponytail: entries are summed in memory; move to a SQL `SUM ... GROUP BY` if a
 * cycle ever holds more than a few thousand entries.
 */
export async function readAiCostOverviewLedger(
  workspaceId: string,
  start: Date,
  end: Date,
): Promise<{ entries: OverviewEntryRow[]; sources: OverviewSourceRow[] }> {
  const prisma = getPrisma();
  const [entries, sources] = await Promise.all([
    prisma.costEntry.findMany({
      where: { workspaceId, periodStart: { gte: start, lt: end } },
      select: { amount: true, currency: true, actuality: true, periodEnd: true },
    }),
    prisma.costEntry.findMany({
      where: { workspaceId },
      distinct: ["sourceKind", "sourceProvider"],
      orderBy: { sourceCapturedAt: "desc" },
      select: { sourceKind: true, sourceProvider: true, sourceCapturedAt: true },
    }),
  ]);

  return {
    entries: entries as OverviewEntryRow[],
    sources: sources as OverviewSourceRow[],
  };
}

/** Bound on the values offered per dimension in the explorer's filters. */
const EXPLORER_OPTION_LIMIT = 200;

/**
 * The values each explorer dimension holds in this workspace, for the filter lists and
 * to validate a value read from the URL (M12-02).
 */
export async function listExplorerOptions(workspaceId: string): Promise<ExplorerOptions> {
  const prisma = getPrisma();
  const lists = await Promise.all(
    EXPLORER_DIMENSIONS.map(async ({ column }) => {
      const rows = (await prisma.costEntry.findMany({
        where: { workspaceId, [column]: { not: null } },
        distinct: [column],
        orderBy: { [column]: "asc" },
        take: EXPLORER_OPTION_LIMIT,
        select: { [column]: true },
      })) as unknown as Record<string, string>[];
      return rows.map((row) => row[column]);
    }),
  );

  return Object.fromEntries(
    EXPLORER_DIMENSIONS.map(({ param }, index) => [param, lists[index]]),
  ) as unknown as ExplorerOptions;
}

/**
 * One explorer view: totals grouped by the chosen dimension and currency, and one
 * bounded page of the underlying entries. Both read the same filter, so the entries
 * always add up to the groups.
 */
export async function readCostExplorer(
  workspaceId: string,
  filters: ExplorerFilters,
): Promise<{ groups: ExplorerGroupRow[]; entries: ExplorerEntryRow[]; total: number; page: number; pageCount: number }> {
  const prisma = getPrisma();
  const where = explorerWhere(workspaceId, filters);
  const column = groupColumn(filters);

  const [grouped, total] = await Promise.all([
    prisma.costEntry.groupBy({
      by: [column, "currency"],
      where,
      _sum: { amount: true },
      _count: { _all: true },
    }),
    prisma.costEntry.count({ where }),
  ]);
  const { page, pageCount } = clampPage(filters.page, total);
  const entries = (await prisma.costEntry.findMany({
    where,
    orderBy: [{ periodStart: "desc" }, { id: "desc" }],
    skip: (page - 1) * EXPLORER_PAGE_SIZE,
    take: EXPLORER_PAGE_SIZE,
    select: {
      id: true,
      amount: true,
      currency: true,
      actuality: true,
      sourceKind: true,
      sourceProvider: true,
      sourceExternalId: true,
      sourceImportId: true,
      sourceRowNumber: true,
      sourceCapturedAt: true,
      periodStart: true,
      periodEnd: true,
      projectId: true,
      clientId: true,
      developerId: true,
      repository: true,
      agentId: true,
      environment: true,
      status: true,
    },
  })) as ExplorerEntryRow[];

  const groups = (grouped as unknown as Record<string, unknown>[]).map((row) => ({
    value: (row[column] as string | null) ?? null,
    currency: row.currency as string,
    amount: ((row._sum as { amount: Decimal.Value | null }).amount ?? 0) as Decimal.Value,
    count: (row._count as { _all: number })._all,
  }));

  return { groups, entries, total, page, pageCount };
}

/**
 * AI budgets (M12-03), workspace-scoped. A row whose dimension code is unknown (written
 * by a later version, or by hand) is skipped rather than evaluated on a guess.
 */
export async function listAiBudgets(workspaceId: string): Promise<AiBudget[]> {
  const rows = await getPrisma().aiBudget.findMany({
    where: { workspaceId },
    orderBy: [{ dimension: "asc" }, { dimensionValue: "asc" }, { currency: "asc" }],
    take: MAX_AI_BUDGETS,
  });

  return rows.flatMap((row) =>
    aiBudgetDimension(row.dimension)
      ? [
          {
            id: row.id,
            dimension: row.dimension as AiBudgetDimension,
            dimensionValue: row.dimensionValue,
            amount: new Decimal(row.amount.toString()),
            currency: assertCurrency(row.currency),
          },
        ]
      : [],
  );
}

export class AiBudgetLimitError extends Error {
  constructor() {
    super(`A workspace holds at most ${MAX_AI_BUDGETS} AI budgets.`);
    this.name = "AiBudgetLimitError";
  }
}

/**
 * Creates the budget, or replaces the cap of the one with the same scope and currency:
 * saving the same scope twice never creates a duplicate.
 */
export async function upsertAiBudget(
  workspaceId: string,
  input: AiBudgetInput,
): Promise<{ id: string; created: boolean }> {
  const prisma = getPrisma();
  const key = {
    workspaceId,
    dimension: input.dimension,
    dimensionValue: input.dimensionValue,
    currency: input.currency,
  };

  const existing = await prisma.aiBudget.findUnique({
    where: { workspaceId_dimension_dimensionValue_currency: key },
    select: { id: true },
  });
  if (existing) {
    await prisma.aiBudget.update({
      where: { id: existing.id },
      data: { amount: input.amount.toFixed(2) },
    });
    return { id: existing.id, created: false };
  }

  if ((await prisma.aiBudget.count({ where: { workspaceId } })) >= MAX_AI_BUDGETS) {
    throw new AiBudgetLimitError();
  }
  const created = await prisma.aiBudget.create({
    data: { ...key, amount: input.amount.toFixed(2) },
    select: { id: true },
  });
  return { id: created.id, created: true };
}

/** `false` when the budget is not in this workspace. */
export async function deleteAiBudget(workspaceId: string, budgetId: string): Promise<boolean> {
  const { count } = await getPrisma().aiBudget.deleteMany({ where: { id: budgetId, workspaceId } });
  return count === 1;
}

/**
 * Each budget's spend over `[start, end)`, by the overview's rule: entries whose period
 * starts in the cycle, in the budget's currency, refunds included. One grouped query
 * per dimension in use; `entryCount: 0` reads "no data", which keeps a rule quiet.
 */
export async function readAiBudgetSpend(
  workspaceId: string,
  budgets: readonly AiBudget[],
  start: Date,
  end: Date,
): Promise<AiBudgetSpend[]> {
  const prisma = getPrisma();
  const where = { workspaceId, periodStart: { gte: start, lt: end } };
  const dimensions = [...new Set(budgets.map((budget) => budget.dimension))];

  const sums = new Map<string, { spent: Decimal; entryCount: number }>();
  await Promise.all(
    dimensions.map(async (code) => {
      const column = aiBudgetDimension(code)!.column;
      const groups = (await prisma.costEntry.groupBy({
        by: column ? [column, "currency"] : ["currency"],
        where,
        _sum: { amount: true },
        _count: { _all: true },
      })) as unknown as Record<string, unknown>[];

      for (const group of groups) {
        const value = column ? ((group[column] as string | null) ?? null) : "";
        if (value === null) continue;
        sums.set(`${code}|${value}|${group.currency as string}`, {
          spent: new Decimal(((group._sum as { amount: Decimal.Value | null }).amount ?? 0).toString()),
          entryCount: (group._count as { _all: number })._all,
        });
      }
    }),
  );

  return budgets.map((budget) => ({
    budgetId: budget.id,
    ...(sums.get(`${budget.dimension}|${budget.dimensionValue}|${budget.currency}`) ?? {
      spent: new Decimal(0),
      entryCount: 0,
    }),
  }));
}

/* AI spend threshold recommendations (M17-02). */

/**
 * Ledger rows of one recommendation window, bounded like the budget series. A cut is
 * reported so the caller hides recommendations instead of computing on partial history.
 */
export async function listAiRecommendationHistory(
  workspaceId: string,
  window: { from: Date; to: Date },
): Promise<{ rows: AiSpendHistoryRow[]; truncated: boolean }> {
  const rows = await getPrisma().costEntry.findMany({
    where: { workspaceId, periodStart: { gte: window.from, lt: window.to } },
    orderBy: [{ periodStart: "asc" }, { id: "asc" }],
    take: AI_RECOMMENDATION_ROW_LIMIT + 1,
    select: {
      periodStart: true,
      amount: true,
      currency: true,
      sourceProvider: true,
      projectId: true,
      clientId: true,
      developerId: true,
      agentId: true,
      tags: true,
    },
  });
  const truncated = rows.length > AI_RECOMMENDATION_ROW_LIMIT;

  return {
    rows: (truncated ? rows.slice(0, AI_RECOMMENDATION_ROW_LIMIT) : rows).map((row) => ({
      periodStart: row.periodStart,
      amount: new Decimal(row.amount.toString()),
      currency: assertCurrency(row.currency),
      sourceProvider: row.sourceProvider,
      projectId: row.projectId,
      clientId: row.clientId,
      developerId: row.developerId,
      agentId: row.agentId,
      tags: row.tags,
    })),
    truncated,
  };
}

/** Actual spend of one scope and currency over `[from, to)`, by the AI budget spend rule. */
export async function readAiScopeSpend(
  workspaceId: string,
  scope: AiRecommendationScope,
  range: { from: Date; to: Date },
): Promise<{ total: Decimal; entryCount: number }> {
  const dimensionWhere =
    scope.dimension === "provider"
      ? { sourceProvider: scope.dimensionValue }
      : scope.dimension === "project"
        ? { projectId: scope.dimensionValue }
        : scope.dimension === "client"
          ? { clientId: scope.dimensionValue }
          : scope.dimension === "developer"
            ? { developerId: scope.dimensionValue }
            : scope.dimension === "agent"
              ? { agentId: scope.dimensionValue }
              : {};

  const aggregate = await getPrisma().costEntry.aggregate({
    where: {
      workspaceId,
      currency: scope.currency,
      periodStart: { gte: range.from, lt: range.to },
      ...dimensionWhere,
    },
    _sum: { amount: true },
    _count: { _all: true },
  });

  return {
    total: new Decimal((aggregate._sum.amount ?? 0).toString()),
    entryCount: aggregate._count._all,
  };
}

class AiBudgetNotWritableError extends Error {
  constructor() {
    super("The recommended AI budget is no longer writable.");
    this.name = "AiBudgetNotWritableError";
  }
}

export type AiSpendDecisionResult =
  | { status: "ok"; recommendationId: string }
  | { status: "already" }
  | { status: "budget_not_writable" };

/**
 * Accepts one AI spend threshold recommendation (M17-02): the decision row and the
 * `AiBudget` change land together, with the snapshot undo needs.
 */
export async function applyAiSpendRecommendationDecision(
  viewer: Viewer,
  input: { recommendation: AiSpendRecommendation },
): Promise<AiSpendDecisionResult> {
  const recommendation = input.recommendation;
  const scope = recommendation.scope;
  let recommendationId = "";

  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(tx, viewer, recommendation, {
        status: "ACCEPTED",
        snoozedUntil: null,
      });

      let previousState: Prisma.InputJsonObject;
      if (recommendation.currentBudget) {
        const { count } = await tx.aiBudget.updateMany({
          where: {
            id: recommendation.currentBudget.id,
            workspaceId: viewer.workspaceId,
            dimension: scope.dimension,
            dimensionValue: scope.dimensionValue,
            currency: scope.currency,
          },
          data: { amount: recommendation.proposedAmount.toFixed(2) },
        });
        if (count !== 1) {
          throw new AiBudgetNotWritableError();
        }
        previousState = {
          budgetId: recommendation.currentBudget.id,
          previousAmount: recommendation.currentBudget.amount.toFixed(2),
        };
      } else {
        const created = await tx.aiBudget.create({
          data: {
            workspaceId: viewer.workspaceId,
            dimension: scope.dimension,
            dimensionValue: scope.dimensionValue,
            currency: scope.currency,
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
    if (error instanceof AiBudgetNotWritableError) {
      return { status: "budget_not_writable" };
    }
    if (isUniqueConstraintError(error)) {
      return { status: "already" };
    }
    throw error;
  }
}

export type SimpleAiSpendDecisionResult =
  | { status: "ok"; recommendationId: string }
  | { status: "already" };

/** Dismisses one AI spend threshold recommendation; no budget is touched. */
export async function dismissAiSpendRecommendationDecision(
  viewer: Viewer,
  input: { recommendation: AiSpendRecommendation },
): Promise<SimpleAiSpendDecisionResult> {
  let recommendationId = "";
  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(
        tx,
        viewer,
        input.recommendation,
        { status: "DISMISSED", snoozedUntil: null },
      );
    });
    return { status: "ok", recommendationId };
  } catch (error) {
    if (error instanceof RecommendationAlreadyDecidedError || isUniqueConstraintError(error)) {
      return { status: "already" };
    }
    throw error;
  }
}

/** Defers one AI spend threshold recommendation until `snoozedUntil`. */
export async function snoozeAiSpendRecommendationDecision(
  viewer: Viewer,
  input: { recommendation: AiSpendRecommendation; snoozedUntil: Date },
): Promise<SimpleAiSpendDecisionResult> {
  let recommendationId = "";
  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(
        tx,
        viewer,
        input.recommendation,
        { status: "SNOOZED", snoozedUntil: input.snoozedUntil },
      );
    });
    return { status: "ok", recommendationId };
  } catch (error) {
    if (error instanceof RecommendationAlreadyDecidedError || isUniqueConstraintError(error)) {
      return { status: "already" };
    }
    throw error;
  }
}

export type AiSpendUndoResult =
  | { status: "ok" }
  | { status: "not_found" }
  | { status: "not_accepted" }
  | { status: "changed" };

/**
 * Undoes an AI cap acceptance strictly (M17-02): the `AiBudget` row must still hold
 * exactly what acceptance wrote (same amount, same scope); otherwise nothing changes
 * and `changed` is returned. Restores the previous amount or deletes the created row.
 */
export async function undoAiSpendRecommendationDecision(
  viewer: Viewer,
  recommendationId: string,
): Promise<AiSpendUndoResult> {
  return getPrisma().$transaction(async (tx) => {
    const row = await tx.recommendation.findFirst({
      where: {
        id: recommendationId,
        workspaceId: viewer.workspaceId,
        kind: AI_RECOMMENDATION_KIND,
      },
      select: { id: true, status: true, proposedAction: true, previousState: true },
    });
    if (!row) {
      return { status: "not_found" };
    }
    if (row.status !== "ACCEPTED") {
      return { status: "not_accepted" };
    }

    const action = parseAiSpendAction(row.proposedAction);
    const previous = parseAiSpendPreviousState(row.previousState);
    if (!action || !previous) {
      return { status: "changed" };
    }

    const appliedAmount = new Decimal(action.amount).toFixed(2);
    const target = {
      workspaceId: viewer.workspaceId,
      dimension: action.dimension,
      dimensionValue: action.dimensionValue,
      currency: action.currency,
      amount: appliedAmount,
    };

    if ("createdBudgetId" in previous) {
      const { count } = await tx.aiBudget.deleteMany({
        where: { id: previous.createdBudgetId, ...target },
      });
      if (count !== 1) {
        return { status: "changed" };
      }
    } else {
      const { count } = await tx.aiBudget.updateMany({
        where: { id: previous.budgetId, ...target },
        data: { amount: previous.previousAmount },
      });
      if (count !== 1) {
        return { status: "changed" };
      }
    }

    const { count } = await tx.recommendation.updateMany({
      where: { id: row.id, workspaceId: viewer.workspaceId, status: "ACCEPTED" },
      data: { status: "UNDONE", undoneAt: new Date(), userId: viewer.userId },
    });

    return count === 1 ? { status: "ok" } : { status: "not_accepted" };
  });
}

/* Unallocated-cost inbox (M9-06). */

export const INBOX_PAGE_SIZE = 200;

export type InboxEntry = {
  readonly entry: CostEntry;
  readonly totals: CostEntryTotals;
};

/**
 * Draft entries, newest period first, with their allocated and unallocated split.
 * Finalized entries are history: they never come back into the inbox. `truncated`
 * says the bound cut the list, so the page never presents a prefix as everything.
 */
export async function listInboxEntries(
  workspaceId: string,
  options: { take?: number } = {},
): Promise<{ entries: InboxEntry[]; truncated: boolean }> {
  const take = Math.min(Math.max(1, options.take ?? INBOX_PAGE_SIZE), INBOX_PAGE_SIZE);
  const rows = (await getPrisma().costEntry.findMany({
    where: { workspaceId, status: "DRAFT" },
    orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    take: take + 1,
    select: { ...COST_ENTRY_SELECT, allocations: { select: COST_ALLOCATION_SELECT } },
  })) as (CostEntryRow & { allocations: CostAllocationRow[] })[];

  const entries = rows.slice(0, take).map((row) => {
    const entry = toCostEntry(row);
    const allocations = row.allocations.map((allocation) =>
      toCostAllocation(allocation, entry.amount.currency),
    );
    return { entry, totals: totalsOf(entry, allocations) };
  });

  return { entries, truncated: rows.length > take };
}

export type UnallocatedSummary = {
  readonly currency: Currency;
  readonly total: Decimal;
  readonly allocated: Decimal;
  /** `total - allocated`, finalized entries included: what no dimension carries yet. */
  readonly unallocated: Decimal;
  readonly draftCount: number;
  readonly entryCount: number;
};

/**
 * Workspace-wide totals per currency, aggregated in the database rather than summed
 * from a bounded page. Currencies are never added together.
 */
export async function summarizeUnallocatedCosts(
  workspaceId: string,
): Promise<UnallocatedSummary[]> {
  const prisma = getPrisma();
  const groups = await prisma.costEntry.groupBy({
    by: ["currency", "status"],
    where: { workspaceId },
    orderBy: [{ currency: "asc" }, { status: "asc" }],
    _sum: { amount: true },
    _count: { _all: true },
  });
  const entryGroups = groups as unknown as {
    currency: string;
    status: string;
    _sum: { amount: Decimal.Value | null };
    _count: { _all: number };
  }[];

  const allocatedRows = await prisma.$queryRaw<{ currency: string; allocated: Decimal.Value }[]>`
    SELECT e."currency" AS "currency", COALESCE(SUM(a."amount"), 0) AS "allocated"
    FROM "CostAllocation" a
    JOIN "CostEntry" e ON e."id" = a."entryId"
    WHERE e."workspaceId" = ${workspaceId}
    GROUP BY e."currency"`;

  const allocatedByCurrency = new Map(
    allocatedRows.map((row) => [row.currency.trim(), new Decimal(row.allocated.toString())]),
  );
  const byCurrency = new Map<string, { total: Decimal; draftCount: number; entryCount: number }>();

  for (const group of entryGroups) {
    const currency = group.currency.trim();
    const current = byCurrency.get(currency) ?? { total: new Decimal(0), draftCount: 0, entryCount: 0 };
    byCurrency.set(currency, {
      total: current.total.plus(new Decimal((group._sum.amount ?? 0).toString())),
      draftCount: current.draftCount + (group.status === "DRAFT" ? group._count._all : 0),
      entryCount: current.entryCount + group._count._all,
    });
  }

  return [...byCurrency.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, { total, draftCount, entryCount }]) => {
      const allocated = allocatedByCurrency.get(currency) ?? new Decimal(0);
      return {
        currency: costMoney(total, currency).currency,
        total,
        allocated,
        unallocated: total.minus(allocated),
        draftCount,
        entryCount,
      };
    });
}

/**
 * Imported AI provider cost lines (M11-02).
 *
 * Upserted on `(workspaceId, connectionKey, externalId)`: a re-run of the same window
 * rewrites the lines it already holds — a provider may revise a day that was still
 * open — and never adds a duplicate.
 */
export async function upsertAiCostLines(
  workspaceId: string,
  input: {
    connectionKey: string;
    provider: string;
    records: readonly AiCostRecord[];
    fetchedAt: Date;
  },
): Promise<number> {
  const prisma = getPrisma();

  await prisma.$transaction(
    input.records.map((record) => {
      const values = {
        provider: input.provider,
        scopeId: record.scopeId,
        model: record.model,
        periodStart: record.periodStart,
        periodEnd: record.periodEnd,
        amount: new Decimal(record.amount),
        currency: record.currency,
        dimensions: { ...record.dimensions },
        fetchedAt: input.fetchedAt,
      };

      return prisma.aiCostLine.upsert({
        where: {
          workspaceId_connectionKey_externalId: {
            workspaceId,
            connectionKey: input.connectionKey,
            externalId: record.externalId,
          },
        },
        create: {
          workspaceId,
          connectionKey: input.connectionKey,
          externalId: record.externalId,
          ...values,
        },
        update: values,
      });
    }),
  );

  return input.records.length;
}

/**
 * Imported AI provider usage lines (M11-03), upserted on the same key and for the same
 * reason as `upsertAiCostLines`: a re-run never adds a duplicate.
 */
export async function upsertAiUsageLines(
  workspaceId: string,
  input: {
    connectionKey: string;
    provider: string;
    records: readonly AiUsageRecord[];
    fetchedAt: Date;
  },
): Promise<number> {
  const prisma = getPrisma();

  await prisma.$transaction(
    input.records.map((record) => {
      const values = {
        provider: input.provider,
        scopeId: record.scopeId,
        model: record.model,
        periodStart: record.periodStart,
        periodEnd: record.periodEnd,
        inputTokens: BigInt(record.inputTokens),
        outputTokens: BigInt(record.outputTokens),
        cachedInputTokens: record.cachedInputTokens === null ? null : BigInt(record.cachedInputTokens),
        reasoningTokens: record.reasoningTokens === null ? null : BigInt(record.reasoningTokens),
        requests: record.requests,
        dimensions: { ...record.dimensions },
        fetchedAt: input.fetchedAt,
      };

      return prisma.aiUsageLine.upsert({
        where: {
          workspaceId_connectionKey_externalId: {
            workspaceId,
            connectionKey: input.connectionKey,
            externalId: record.externalId,
          },
        },
        create: {
          workspaceId,
          connectionKey: input.connectionKey,
          externalId: record.externalId,
          ...values,
        },
        update: values,
      });
    }),
  );

  return input.records.length;
}

/**
 * Stored total per currency of the lines whose bucket starts inside `[start, end)`:
 * the imported side of a reconciliation, summed by PostgreSQL in exact decimals.
 */
export async function sumAiCostLines(
  workspaceId: string,
  input: { connectionKey: string; start: Date; end: Date },
): Promise<Map<string, Decimal>> {
  const rows = await getPrisma().aiCostLine.groupBy({
    by: ["currency"],
    where: {
      workspaceId,
      connectionKey: input.connectionKey,
      periodStart: { gte: input.start, lt: input.end },
    },
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => [row.currency, new Decimal(row._sum.amount?.toString() ?? "0")]),
  );
}
