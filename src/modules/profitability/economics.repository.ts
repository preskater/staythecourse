import Decimal from "decimal.js";
import { dateOnlyInTimeZone } from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import { normalizeRepository } from "@/modules/micro-business/mapping";
import { listRevenueDocuments } from "@/modules/micro-business/repository";
import type { RevenueDocumentRecord } from "@/modules/micro-business/revenue";
import type { ForecastEstimateInput } from "./forecast";

/**
 * Reads of the project economics page (M15-03), all workspace-scoped.
 *
 * Authorization is the caller's job (`economics.service.ts`): the cost ledger and the
 * estimates are confidential and are read only for a role holding `read-internal-rates`.
 */

/** Upper bound of the manual estimates read: a truncated history would mislead. */
export const MAX_ECONOMICS_ESTIMATES = 1000;
/** Bounded lists shown for information (imported invoices, time entries). */
export const IMPORTED_INVOICE_PAGE = 200;
export const TIME_ENTRY_PAGE = 200;

export class EconomicsInputTooLargeError extends Error {
  constructor() {
    super(`More than ${MAX_ECONOMICS_ESTIMATES} estimates: the variance cannot be computed.`);
    this.name = "EconomicsInputTooLargeError";
  }
}

const decimal = (value: Decimal.Value) => new Decimal(value.toString());

/** The project's manual revenue documents with their settling rows. */
export async function listProjectRevenueDocuments(
  workspaceId: string,
  projectId: string,
): Promise<RevenueDocumentRecord[]> {
  const documents = await listRevenueDocuments(workspaceId);
  return documents.filter((document) => document.projectId === projectId);
}

export type ImportedInvoiceRow = {
  id: string;
  provider: string;
  externalId: string;
  kind: "INVOICE" | "CREDIT_NOTE";
  number: string | null;
  status: string;
  currency: string;
  total: Decimal;
  amountPaid: Decimal;
  amountDue: Decimal;
  /** Issue day in the workspace time zone; `null` when the provider gave none. */
  issuedOn: Date | null;
};

/** Matched provider invoices of the project, newest first, bounded (shown for reference). */
export async function readProjectImportedInvoices(
  workspaceId: string,
  projectId: string,
  timeZone: string,
): Promise<{ invoices: ImportedInvoiceRow[]; truncated: boolean }> {
  const rows = await getPrisma().billingInvoice.findMany({
    where: { workspaceId, projectId },
    orderBy: [{ issuedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
    take: IMPORTED_INVOICE_PAGE + 1,
    select: {
      id: true,
      provider: true,
      externalId: true,
      kind: true,
      number: true,
      status: true,
      currency: true,
      total: true,
      amountPaid: true,
      amountDue: true,
      issuedAt: true,
    },
  });

  const truncated = rows.length > IMPORTED_INVOICE_PAGE;
  const invoices: ImportedInvoiceRow[] = rows.slice(0, IMPORTED_INVOICE_PAGE).map((row) => ({
    id: row.id,
    provider: row.provider,
    externalId: row.externalId,
    kind: row.kind as "INVOICE" | "CREDIT_NOTE",
    number: row.number,
    status: row.status,
    currency: row.currency.trim(),
    total: decimal(row.total),
    amountPaid: decimal(row.amountPaid),
    amountDue: decimal(row.amountDue),
    issuedOn: row.issuedAt === null ? null : dateOnlyInTimeZone(row.issuedAt, timeZone),
  }));

  return { invoices, truncated };
}

/** Manual remaining-work estimates of the project dated on or before `asOf`. */
export async function readProjectEstimates(
  workspaceId: string,
  projectId: string,
  asOf: Date,
): Promise<ForecastEstimateInput[]> {
  const rows = await getPrisma().projectEstimate.findMany({
    where: { workspaceId, projectId, recordedOn: { lte: asOf } },
    orderBy: [{ recordedOn: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    take: MAX_ECONOMICS_ESTIMATES + 1,
    select: {
      id: true,
      projectId: true,
      currency: true,
      amount: true,
      rationale: true,
      recordedOn: true,
      createdBy: true,
      createdAt: true,
    },
  });

  if (rows.length > MAX_ECONOMICS_ESTIMATES) {
    throw new EconomicsInputTooLargeError();
  }

  return rows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    currency: row.currency.trim(),
    amount: decimal(row.amount),
    rationale: row.rationale,
    recordedOn: row.recordedOn,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }));
}

/**
 * Provider-cased repository names matching the normalised project repositories, so
 * the `/integrations?repo=` link uses the spelling the delivery views store.
 */
export async function readRepositoryNames(
  workspaceId: string,
  normalized: readonly string[],
): Promise<Map<string, string>> {
  if (normalized.length === 0) return new Map();

  const prisma = getPrisma();
  const where = {
    connection: { workspaceId },
    repository: { in: [...normalized], mode: "insensitive" as const },
  };
  const [issues, pulls] = await Promise.all([
    prisma.issueSnapshot.findMany({
      where,
      select: { repository: true },
      distinct: ["repository"],
      take: 50,
    }),
    prisma.pullRequestSnapshot.findMany({
      where,
      select: { repository: true },
      distinct: ["repository"],
      take: 50,
    }),
  ]);

  const names = new Map<string, string>();
  for (const row of [...issues, ...pulls]) {
    names.set(normalizeRepository(row.repository), row.repository);
  }
  return names;
}

export type TimeEntryRow = {
  id: string;
  spentOn: Date;
  repository: string;
  mergeRequestNumber: number | null;
  durationMinutes: number;
  provider: string;
};

/** Time entries linked to the project: exact total + bounded newest-first rows. */
export async function readProjectTimeEntries(
  workspaceId: string,
  projectId: string,
  asOf: Date,
): Promise<{
  totalMinutes: number;
  count: number;
  rows: TimeEntryRow[];
  truncated: boolean;
}> {
  const prisma = getPrisma();
  const where = { workspaceId, projectId, spentOn: { lte: asOf } };
  const [aggregate, rows] = await Promise.all([
    prisma.timeEntry.aggregate({
      where,
      _sum: { durationMinutes: true },
      _count: { _all: true },
    }),
    prisma.timeEntry.findMany({
      where,
      orderBy: [{ spentOn: "desc" }, { id: "asc" }],
      take: TIME_ENTRY_PAGE + 1,
      select: {
        id: true,
        spentOn: true,
        repository: true,
        mergeRequestNumber: true,
        durationMinutes: true,
        provider: true,
      },
    }),
  ]);

  const truncated = rows.length > TIME_ENTRY_PAGE;
  return {
    totalMinutes: aggregate._sum.durationMinutes ?? 0,
    count: aggregate._count._all,
    rows: rows.slice(0, TIME_ENTRY_PAGE) as TimeEntryRow[],
    truncated,
  };
}
