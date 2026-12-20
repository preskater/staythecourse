import { Prisma } from "@/generated/prisma/client";
import Decimal from "decimal.js";
import { assertCurrency, type Currency } from "@/lib/money";
import { todayDateOnly } from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import type { RecurrenceFrequency } from "@/modules/budget/recurrence";
import type {
  BillingModel,
  ClientSummary,
  ProjectStatus,
  ProjectSummary,
} from "./domain";
import type { RevenueDocumentKind, RevenueDocumentRecord } from "./revenue";
import type { BillingRateRecord, InternalCostRateRecord } from "./rates";
import type { BusinessExpenseKind, BusinessExpenseRecord } from "./expenses";
import type { BusinessTransfer } from "./business-transfer";
import {
  formatQuoteNumber,
  legacyPaymentAccountOf,
  numberPatternError,
  parseQuoteNumber,
  readClientSnapshot,
  readPaymentAccountSnapshot,
  readSellerSnapshot,
  type ClientSnapshot,
  type PaymentAccountSnapshot,
  type QuoteDiscountKind,
  type QuotePaymentMethod,
  type QuoteRecord,
  type QuoteSaleType,
  type QuoteStatus,
  type QuoteUnit,
} from "./quotes";
import {
  toSellerSnapshot,
  type PaymentAccountRecord,
  type PaymentAccountWriteInput,
  type SellerSettingRecord,
  type ValidatedSellerSettingInput,
} from "./seller-settings";

/**
 * Micro-business persistence. Every query is scoped to the workspace resolved from the
 * session; an identifier sent by a browser is therefore simply "not found" here.
 *
 * Archived rows are read like any other: the listing carries the `archived` flag, and
 * the archive stamp is the only column a write touches. Nothing is ever deleted.
 */

const CLIENT_SELECT = {
  id: true,
  name: true,
  contactName: true,
  email: true,
  notes: true,
  legalId: true,
  addressLine1: true,
  addressLine2: true,
  postalCode: true,
  city: true,
  country: true,
  vatNumber: true,
  archivedAt: true,
  _count: { select: { projects: true } },
  projects: {
    where: { archivedAt: null, status: { not: "COMPLETED" } },
    select: { id: true },
  },
} as const;

type ClientRow = {
  id: string;
  name: string;
  contactName: string | null;
  email: string | null;
  notes: string | null;
  legalId: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
  vatNumber: string | null;
  archivedAt: Date | null;
  _count: { projects: number };
  projects: { id: string }[];
};

const PROJECT_SELECT = {
  id: true,
  name: true,
  billingReference: true,
  clientId: true,
  billingModel: true,
  status: true,
  currency: true,
  startDate: true,
  endDate: true,
  notes: true,
  archivedAt: true,
  client: { select: { name: true } },
} as const;

type ProjectRow = {
  id: string;
  name: string;
  billingReference?: string | null;
  clientId: string | null;
  billingModel: string;
  status: string;
  currency: string;
  startDate: Date | null;
  endDate: Date | null;
  notes: string | null;
  archivedAt: Date | null;
  client: { name: string } | null;
};

function toClientSummary(row: ClientRow): ClientSummary {
  return {
    id: row.id,
    name: row.name,
    contactName: row.contactName,
    email: row.email,
    notes: row.notes,
    legalId: row.legalId,
    addressLine1: row.addressLine1,
    addressLine2: row.addressLine2,
    postalCode: row.postalCode,
    city: row.city,
    country: row.country,
    vatNumber: row.vatNumber,
    archived: row.archivedAt !== null,
    projectCount: row._count.projects,
    activeProjectCount: row.projects.length,
  };
}

function toProjectSummary(row: ProjectRow): ProjectSummary {
  return {
    id: row.id,
    name: row.name,
    billingReference: row.billingReference ?? null,
    clientId: row.clientId,
    clientName: row.client?.name ?? null,
    billingModel: row.billingModel as BillingModel,
    status: row.status as ProjectStatus,
    currency: assertCurrency(row.currency),
    startDate: row.startDate,
    endDate: row.endDate,
    notes: row.notes,
    archived: row.archivedAt !== null,
  };
}

/** Every client of the workspace, archived ones included, active first. */
export async function listClients(workspaceId: string): Promise<ClientSummary[]> {
  const rows = await getPrisma().client.findMany({
    where: { workspaceId },
    select: CLIENT_SELECT,
    orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { name: "asc" }],
  });

  return rows.map(toClientSummary);
}

/** One client by identifier, archived ones included; used by the management screen. */
export async function findClient(
  workspaceId: string,
  clientId: string,
): Promise<ClientSummary | null> {
  const row = await getPrisma().client.findFirst({
    where: { id: clientId, workspaceId },
    select: CLIENT_SELECT,
  });

  return row ? toClientSummary(row) : null;
}

export type ClientWriteInput = {
  name: string;
  contactName: string | null;
  email: string | null;
  notes: string | null;
  legalId: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string | null;
  vatNumber: string | null;
};

/** The DB column is non-null: an empty (or malformed) country means the default. */
function clientCountry(country: string | null): string {
  return typeof country === "string" && country.trim() !== "" ? country.trim() : "France";
}

export async function createClient(
  input: ClientWriteInput & { workspaceId: string },
): Promise<{ id: string }> {
  return getPrisma().client.create({
    data: {
      workspaceId: input.workspaceId,
      name: input.name.trim(),
      contactName: input.contactName,
      email: input.email,
      notes: input.notes,
      legalId: input.legalId,
      addressLine1: input.addressLine1,
      addressLine2: input.addressLine2,
      postalCode: input.postalCode,
      city: input.city,
      country: clientCountry(input.country),
      vatNumber: input.vatNumber,
    },
    select: { id: true },
  });
}

/** Updates workspace-scoped only: a client from another workspace matches nothing. */
export async function updateClient(
  workspaceId: string,
  clientId: string,
  input: ClientWriteInput,
): Promise<boolean> {
  const { count } = await getPrisma().client.updateMany({
    where: { id: clientId, workspaceId },
    data: {
      name: input.name.trim(),
      contactName: input.contactName,
      email: input.email,
      notes: input.notes,
      legalId: input.legalId,
      addressLine1: input.addressLine1,
      addressLine2: input.addressLine2,
      postalCode: input.postalCode,
      city: input.city,
      country: clientCountry(input.country),
      vatNumber: input.vatNumber,
    },
  });

  return count === 1;
}

/**
 * Archives or restores a client.
 *
 * Only the stamp changes: the name, the contact details and every linked project stay,
 * and restoring clears the stamp without touching anything else.
 */
export async function setClientArchived(
  workspaceId: string,
  clientId: string,
  archived: boolean,
): Promise<boolean> {
  const { count } = await getPrisma().client.updateMany({
    where: { id: clientId, workspaceId },
    data: { archivedAt: archived ? new Date() : null },
  });

  return count === 1;
}

/** Every project of the workspace, archived ones included, active first. */
export async function listProjects(workspaceId: string): Promise<ProjectSummary[]> {
  const rows = await getPrisma().project.findMany({
    where: { workspaceId },
    select: PROJECT_SELECT,
    orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { name: "asc" }],
  });

  return rows.map(toProjectSummary);
}

/** One project by identifier, archived ones included. */
export async function findProject(
  workspaceId: string,
  projectId: string,
): Promise<ProjectSummary | null> {
  const row = await getPrisma().project.findFirst({
    where: { id: projectId, workspaceId },
    select: PROJECT_SELECT,
  });

  return row ? toProjectSummary(row) : null;
}

export type ProjectWriteInput = {
  name: string;
  billingReference: string | null;
  clientId: string | null;
  billingModel: BillingModel;
  status: ProjectStatus;
  currency: Currency;
  startDate: Date | null;
  endDate: Date | null;
  notes: string | null;
};

function toProjectData(input: ProjectWriteInput) {
  return {
    name: input.name.trim(),
    billingReference: input.billingReference?.trim() || null,
    clientId: input.clientId,
    billingModel: input.billingModel,
    status: input.status,
    currency: input.currency,
    startDate: input.startDate,
    endDate: input.endDate,
    notes: input.notes,
  };
}

/** The client must belong to the same workspace: a foreign identifier links nothing. */
async function clientBelongsToWorkspace(workspaceId: string, clientId: string): Promise<boolean> {
  const client = await getPrisma().client.findFirst({
    where: { id: clientId, workspaceId },
    select: { id: true },
  });

  return client !== null;
}

/** Creates a project, or `null` when its client does not belong to this workspace. */
export async function createProject(
  input: ProjectWriteInput & { workspaceId: string },
): Promise<{ id: string } | null> {
  if (input.clientId !== null && !(await clientBelongsToWorkspace(input.workspaceId, input.clientId))) {
    return null;
  }

  return getPrisma().project.create({
    data: { workspaceId: input.workspaceId, ...toProjectData(input) },
    select: { id: true },
  });
}

/** Updates workspace-scoped only; `null` means the client link is not allowed. */
export async function updateProject(
  workspaceId: string,
  projectId: string,
  input: ProjectWriteInput,
): Promise<boolean> {
  if (input.clientId !== null && !(await clientBelongsToWorkspace(workspaceId, input.clientId))) {
    return false;
  }

  const { count } = await getPrisma().project.updateMany({
    where: { id: projectId, workspaceId },
    data: toProjectData(input),
  });

  return count === 1;
}

/**
 * Archives or restores a project.
 *
 * The archive stamp is the only column written, so an archived project keeps its
 * billing model, its dates, its notes and its client link untouched.
 */
export async function setProjectArchived(
  workspaceId: string,
  projectId: string,
  archived: boolean,
): Promise<boolean> {
  const { count } = await getPrisma().project.updateMany({
    where: { id: projectId, workspaceId },
    data: { archivedAt: archived ? new Date() : null },
  });

  return count === 1;
}

/**
 * Revenue persistence (M10-02).
 *
 * A document, its credit notes and its payments/refunds/write-offs are read together:
 * every derived figure needs the whole set, and reading it in one query keeps the page
 * free of N+1 lookups. Every query is workspace-scoped; a foreign identifier is simply
 * "not found".
 *
 * The write paths here do not re-check business rules (overpayment, credit-note
 * limits): the Server Actions compute the current statement first and refuse before
 * calling. A `ponytail:` note in the action names the single-user concurrency limit.
 */

const REVENUE_DOCUMENT_SELECT = {
  id: true,
  kind: true,
  projectId: true,
  clientId: true,
  currency: true,
  amount: true,
  issuedOn: true,
  dueOn: true,
  recognizedOn: true,
  recognizedAmount: true,
  notes: true,
  project: { select: { name: true } },
  client: { select: { name: true } },
  creditNoteFor: { select: { id: true, issuedOn: true } },
  creditedBy: { select: { id: true, amount: true, issuedOn: true } },
  payments: { select: { id: true, amount: true, paidOn: true } },
  refunds: { select: { id: true, amount: true, refundedOn: true } },
  writeOffs: { select: { id: true, amount: true, writtenOffOn: true } },
} as const;

type RevenueDocumentRow = {
  id: string;
  kind: string;
  projectId: string;
  clientId: string | null;
  currency: string;
  amount: Decimal;
  issuedOn: Date;
  dueOn: Date | null;
  recognizedOn: Date | null;
  recognizedAmount: Decimal | null;
  notes: string | null;
  project: { name: string };
  client: { name: string } | null;
  creditNoteFor: { id: string; issuedOn: Date } | null;
  creditedBy: { id: string; amount: Decimal; issuedOn: Date }[];
  payments: { id: string; amount: Decimal; paidOn: Date }[];
  refunds: { id: string; amount: Decimal; refundedOn: Date }[];
  writeOffs: { id: string; amount: Decimal; writtenOffOn: Date }[];
};

function toRevenueDocumentRecord(row: RevenueDocumentRow): RevenueDocumentRecord {
  return {
    id: row.id,
    kind: row.kind as RevenueDocumentKind,
    projectId: row.projectId,
    projectName: row.project.name,
    clientId: row.clientId,
    clientName: row.client?.name ?? null,
    currency: assertCurrency(row.currency),
    amount: new Decimal(row.amount.toString()),
    issuedOn: row.issuedOn,
    dueOn: row.dueOn,
    recognizedOn: row.recognizedOn,
    recognizedAmount:
      row.recognizedAmount === null ? null : new Decimal(row.recognizedAmount.toString()),
    notes: row.notes,
    creditNoteFor: row.creditNoteFor,
    creditedBy: row.creditedBy.map((note) => ({
      id: note.id,
      amount: new Decimal(note.amount.toString()),
      issuedOn: note.issuedOn,
    })),
    payments: row.payments.map((payment) => ({
      id: payment.id,
      amount: new Decimal(payment.amount.toString()),
      paidOn: payment.paidOn,
    })),
    refunds: row.refunds.map((refund) => ({
      id: refund.id,
      amount: new Decimal(refund.amount.toString()),
      refundedOn: refund.refundedOn,
    })),
    writeOffs: row.writeOffs.map((writeOff) => ({
      id: writeOff.id,
      amount: new Decimal(writeOff.amount.toString()),
      writtenOffOn: writeOff.writtenOffOn,
    })),
  };
}

/** Every document of the workspace, newest issue first. */
export async function listRevenueDocuments(
  workspaceId: string,
): Promise<RevenueDocumentRecord[]> {
  const rows = await getPrisma().revenueDocument.findMany({
    where: { workspaceId },
    select: REVENUE_DOCUMENT_SELECT,
    orderBy: [{ issuedOn: "desc" }, { createdAt: "desc" }],
  });

  return rows.map(toRevenueDocumentRecord);
}

/** Upper bound of one project's revenue documents read in one pass (M15-03). */
export const MAX_PROJECT_REVENUE_DOCUMENTS = 5000;

export class ProjectRevenueTooLargeError extends Error {
  constructor() {
    super(`More than ${MAX_PROJECT_REVENUE_DOCUMENTS} revenue documents for this project.`);
    this.name = "ProjectRevenueTooLargeError";
  }
}

/** One project's documents with their settling rows, newest issue first, bounded. */
export async function listRevenueDocumentsForProject(
  workspaceId: string,
  projectId: string,
): Promise<RevenueDocumentRecord[]> {
  const rows = await getPrisma().revenueDocument.findMany({
    where: { workspaceId, projectId },
    select: REVENUE_DOCUMENT_SELECT,
    orderBy: [{ issuedOn: "desc" }, { createdAt: "desc" }],
    take: MAX_PROJECT_REVENUE_DOCUMENTS + 1,
  });

  if (rows.length > MAX_PROJECT_REVENUE_DOCUMENTS) {
    throw new ProjectRevenueTooLargeError();
  }

  return rows.map(toRevenueDocumentRecord);
}

/** One document by identifier, workspace-scoped, with every settling row. */
export async function findRevenueDocument(
  workspaceId: string,
  documentId: string,
): Promise<RevenueDocumentRecord | null> {
  const row = await getPrisma().revenueDocument.findFirst({
    where: { id: documentId, workspaceId },
    select: REVENUE_DOCUMENT_SELECT,
  });

  return row ? toRevenueDocumentRecord(row) : null;
}

export type RevenueDocumentWriteInput = {
  workspaceId: string;
  projectId: string;
  clientId: string | null;
  creditNoteForId: string | null;
  kind: RevenueDocumentKind;
  currency: Currency;
  amount: Decimal;
  issuedOn: Date;
  dueOn: Date | null;
  recognizedOn: Date | null;
  recognizedAmount: Decimal | null;
  notes: string | null;
};

export async function createRevenueDocument(
  input: RevenueDocumentWriteInput,
): Promise<{ id: string }> {
  return getPrisma().revenueDocument.create({
    data: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      clientId: input.clientId,
      creditNoteForId: input.creditNoteForId,
      kind: input.kind,
      currency: input.currency,
      amount: input.amount.toFixed(2),
      issuedOn: input.issuedOn,
      dueOn: input.dueOn,
      recognizedOn: input.recognizedOn,
      recognizedAmount: input.recognizedAmount?.toFixed(2) ?? null,
      notes: input.notes,
    },
    select: { id: true },
  });
}

/**
 * Recurring business expense persistence (M10-05).
 *
 * A definition is read and written as a whole; occurrences are never stored, so the
 * table has no unique date key to maintain and no materialisation can duplicate. Every
 * query is workspace-scoped.
 */

const BUSINESS_EXPENSE_SELECT = {
  id: true,
  label: true,
  vendor: true,
  kind: true,
  amount: true,
  currency: true,
  frequency: true,
  startDate: true,
  endDate: true,
  notes: true,
} as const;

type BusinessExpenseRow = {
  id: string;
  label: string;
  vendor: string | null;
  kind: string;
  amount: Decimal;
  currency: string;
  frequency: string;
  startDate: Date;
  endDate: Date | null;
  notes: string | null;
};

function toBusinessExpenseRecord(row: BusinessExpenseRow): BusinessExpenseRecord {
  return {
    id: row.id,
    label: row.label,
    vendor: row.vendor,
    kind: row.kind as BusinessExpenseKind,
    amount: new Decimal(row.amount.toString()),
    currency: assertCurrency(row.currency),
    frequency: row.frequency as RecurrenceFrequency,
    startDate: row.startDate,
    endDate: row.endDate,
    notes: row.notes,
  };
}

/** Every definition of the workspace, by start date then label. */
export async function listBusinessExpenses(
  workspaceId: string,
): Promise<BusinessExpenseRecord[]> {
  const rows = await getPrisma().businessExpense.findMany({
    where: { workspaceId },
    select: BUSINESS_EXPENSE_SELECT,
    orderBy: [{ startDate: "asc" }, { label: "asc" }],
  });

  return rows.map(toBusinessExpenseRecord);
}

export type BusinessExpenseWriteInput = {
  workspaceId: string;
  label: string;
  vendor: string | null;
  kind: BusinessExpenseKind;
  amount: Decimal;
  currency: Currency;
  frequency: RecurrenceFrequency;
  startDate: Date;
  endDate: Date | null;
  notes: string | null;
};

export async function createBusinessExpense(
  input: BusinessExpenseWriteInput,
): Promise<{ id: string }> {
  return getPrisma().businessExpense.create({
    data: {
      workspaceId: input.workspaceId,
      label: input.label.trim(),
      vendor: input.vendor,
      kind: input.kind,
      amount: input.amount.toFixed(2),
      currency: input.currency,
      frequency: input.frequency,
      startDate: input.startDate,
      endDate: input.endDate,
      notes: input.notes,
    },
    select: { id: true },
  });
}

export type RevenueMovementWriteInput =
  | {
      type: "PAYMENT";
      workspaceId: string;
      documentId: string;
      amount: Decimal;
      date: Date;
      notes: string | null;
    }
  | {
      type: "REFUND";
      workspaceId: string;
      documentId: string;
      amount: Decimal;
      date: Date;
      notes: string | null;
    }
  | {
      type: "WRITE_OFF";
      workspaceId: string;
      documentId: string;
      amount: Decimal;
      date: Date;
      notes: string | null;
    };

/**
 * Records one settlement row on an invoice.
 *
 * The three tables share their shape but keep distinct columns (`paidOn`,
 * `refundedOn`, `writtenOffOn`), so a report can read each movement by its own day
 * without decoding a type. The caller has already checked the amount against the
 * statement.
 */
export async function createRevenueMovement(
  input: RevenueMovementWriteInput,
): Promise<{ id: string }> {
  // Re-checked here as well as in the action: a write keyed only by a browser-supplied
  // document id must never reach another workspace's invoice.
  const document = await getPrisma().revenueDocument.findFirst({
    where: { id: input.documentId, workspaceId: input.workspaceId },
    select: { id: true },
  });
  if (!document) {
    throw new Error("Revenue document not found in this workspace.");
  }

  const shared = {
    workspaceId: input.workspaceId,
    documentId: input.documentId,
    amount: input.amount.toFixed(2),
    notes: input.notes,
  };

  const prisma = getPrisma();

  switch (input.type) {
    case "PAYMENT":
      return prisma.revenuePayment.create({
        data: { ...shared, paidOn: input.date },
        select: { id: true },
      });
    case "REFUND":
      return prisma.revenueRefund.create({
        data: { ...shared, refundedOn: input.date },
        select: { id: true },
      });
    case "WRITE_OFF":
      return prisma.revenueWriteOff.create({
        data: { ...shared, writtenOffOn: input.date },
        select: { id: true },
      });
  }
}

/**
 * Rate persistence (M10-03).
 *
 * Both tables are change points keyed by month. Saving an existing month corrects it
 * (upsert); nothing is deleted, so a period never loses the rate that was in force.
 * The internal rows are only ever read through a permission check in the page and the
 * action; this module itself has no notion of the caller's role.
 */

const BILLING_RATE_SELECT = {
  id: true,
  clientId: true,
  year: true,
  month: true,
  hourlyRate: true,
  currency: true,
  client: { select: { name: true } },
} as const;

type BillingRateRow = {
  id: string;
  clientId: string;
  year: number;
  month: number;
  hourlyRate: Decimal;
  currency: string;
  client: { name: string };
};

const INTERNAL_COST_RATE_SELECT = {
  id: true,
  year: true,
  month: true,
  hourlyRate: true,
  currency: true,
} as const;

type InternalCostRateRow = {
  id: string;
  year: number;
  month: number;
  hourlyRate: Decimal;
  currency: string;
};

function toBillingRateRecord(row: BillingRateRow): BillingRateRecord {
  return {
    id: row.id,
    clientId: row.clientId,
    clientName: row.client.name,
    year: row.year,
    month: row.month,
    hourlyRate: new Decimal(row.hourlyRate.toString()),
    currency: assertCurrency(row.currency),
  };
}

function toInternalCostRateRecord(row: InternalCostRateRow): InternalCostRateRecord {
  return {
    id: row.id,
    year: row.year,
    month: row.month,
    hourlyRate: new Decimal(row.hourlyRate.toString()),
    currency: assertCurrency(row.currency),
  };
}

/** Every billing change point of the workspace, client name then most recent first. */
export async function listBillingRates(
  workspaceId: string,
): Promise<BillingRateRecord[]> {
  const rows = await getPrisma().billingRate.findMany({
    where: { workspaceId },
    select: BILLING_RATE_SELECT,
    orderBy: [{ year: "desc" }, { month: "desc" }],
  });

  return rows
    .map(toBillingRateRecord)
    .sort(
      (left, right) =>
        left.clientName.localeCompare(right.clientName) ||
        right.year - left.year ||
        right.month - left.month,
    );
}

/** Every internal cost change point of the workspace, most recent first. */
export async function listInternalCostRates(
  workspaceId: string,
): Promise<InternalCostRateRecord[]> {
  const rows = await getPrisma().internalCostRate.findMany({
    where: { workspaceId },
    select: INTERNAL_COST_RATE_SELECT,
    orderBy: [{ year: "desc" }, { month: "desc" }],
  });

  return rows.map(toInternalCostRateRecord);
}

export type BillingRateWriteInput = {
  workspaceId: string;
  clientId: string;
  year: number;
  month: number;
  hourlyRate: Decimal;
  currency: Currency;
};

/** Creates or corrects the client's change point for the month; `null` = foreign client. */
export async function upsertBillingRate(
  input: BillingRateWriteInput,
): Promise<BillingRateRecord | null> {
  const client = await getPrisma().client.findFirst({
    where: { id: input.clientId, workspaceId: input.workspaceId },
    select: { id: true },
  });
  if (!client) {
    return null;
  }

  const hourlyRate = input.hourlyRate.toFixed(2);
  const row = await getPrisma().billingRate.upsert({
    where: {
      clientId_year_month: {
        clientId: input.clientId,
        year: input.year,
        month: input.month,
      },
    },
    create: {
      workspaceId: input.workspaceId,
      clientId: input.clientId,
      year: input.year,
      month: input.month,
      hourlyRate,
      currency: input.currency,
    },
    update: { hourlyRate, currency: input.currency },
    select: BILLING_RATE_SELECT,
  });

  return toBillingRateRecord(row);
}

export type InternalCostRateWriteInput = {
  workspaceId: string;
  year: number;
  month: number;
  hourlyRate: Decimal;
  currency: Currency;
};

/** Creates or corrects the workspace's internal cost change point for the month. */
export async function upsertInternalCostRate(
  input: InternalCostRateWriteInput,
): Promise<InternalCostRateRecord> {
  const hourlyRate = input.hourlyRate.toFixed(2);
  const row = await getPrisma().internalCostRate.upsert({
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
      hourlyRate,
      currency: input.currency,
    },
    update: { hourlyRate, currency: input.currency },
    select: INTERNAL_COST_RATE_SELECT,
  });

  return toInternalCostRateRecord(row);
}

/** Deletes one definition, workspace-scoped; `false` means "gone or not yours". */
export async function deleteBusinessExpense(
  workspaceId: string,
  expenseId: string,
): Promise<boolean> {
  const { count } = await getPrisma().businessExpense.deleteMany({
    where: { id: expenseId, workspaceId },
  });

  return count === 1;
}

/**
 * Quotes and seller settings (M10-04 replacement).
 *
 * Every read and write is workspace-scoped. Number allocation is a single atomic SQL
 * update on the seller's row (the yearly reset is decided in the same statement), and
 * the unique (workspaceId, number) index is the final guard: a concurrent creation can
 * only produce a duplicate error, never two quotes with the same number.
 */

const SELLER_SELECT = {
  workspaceId: true,
  name: true,
  legalForm: true,
  shareCapital: true,
  siren: true,
  vatNumber: true,
  email: true,
  phone: true,
  addressLine1: true,
  addressLine2: true,
  postalCode: true,
  city: true,
  country: true,
  logoDataUrl: true,
  bankName: true,
  iban: true,
  bic: true,
  defaultPaymentMethod: true,
  defaultPaymentAccountId: true,
  defaultSpecialMention: true,
  defaultLatePenalties: true,
  defaultRecoveryFee: true,
  defaultDiscountText: true,
  numberPrefix: true,
  numberPattern: true,
  counter: true,
  counterYear: true,
  resetYearly: true,
  createdAt: true,
  updatedAt: true,
} as const;

type SellerSettingRow = {
  workspaceId: string;
  name: string;
  legalForm: string | null;
  shareCapital: Decimal | null;
  siren: string | null;
  vatNumber: string | null;
  email: string | null;
  phone: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
  logoDataUrl: string | null;
  bankName: string | null;
  iban: string | null;
  bic: string | null;
  defaultPaymentMethod: string;
  defaultPaymentAccountId: string | null;
  defaultSpecialMention: string | null;
  defaultLatePenalties: string | null;
  defaultRecoveryFee: Decimal;
  defaultDiscountText: string | null;
  numberPrefix: string;
  numberPattern: string;
  counter: number;
  counterYear: number | null;
  resetYearly: boolean;
  createdAt: Date;
  updatedAt: Date;
};

function toSellerSettingRecord(row: SellerSettingRow): SellerSettingRecord {
  return {
    workspaceId: row.workspaceId,
    name: row.name,
    legalForm: row.legalForm,
    shareCapital:
      row.shareCapital === null ? null : new Decimal(row.shareCapital.toString()),
    siren: row.siren,
    vatNumber: row.vatNumber,
    email: row.email,
    phone: row.phone,
    addressLine1: row.addressLine1,
    addressLine2: row.addressLine2,
    postalCode: row.postalCode,
    city: row.city,
    country: row.country,
    logoDataUrl: row.logoDataUrl,
    bankName: row.bankName,
    iban: row.iban,
    bic: row.bic,
    defaultPaymentMethod: row.defaultPaymentMethod as QuotePaymentMethod,
    defaultPaymentAccountId: row.defaultPaymentAccountId,
    defaultSpecialMention: row.defaultSpecialMention,
    defaultLatePenalties: row.defaultLatePenalties,
    defaultRecoveryFee: new Decimal(row.defaultRecoveryFee.toString()),
    defaultDiscountText: row.defaultDiscountText,
    numberPrefix: row.numberPrefix,
    numberPattern: row.numberPattern,
    counter: row.counter,
    counterYear: row.counterYear,
    resetYearly: row.resetYearly,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const CLIENT_SNAPSHOT_SELECT = {
  name: true,
  contactName: true,
  legalId: true,
  addressLine1: true,
  addressLine2: true,
  postalCode: true,
  city: true,
  country: true,
  email: true,
  vatNumber: true,
} as const;

type ClientSnapshotRow = {
  name: string;
  contactName: string | null;
  legalId: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
  email: string | null;
  vatNumber: string | null;
};

function toClientSnapshot(row: ClientSnapshotRow): ClientSnapshot {
  return {
    name: row.name,
    contactName: row.contactName,
    legalId: row.legalId,
    addressLine1: row.addressLine1,
    addressLine2: row.addressLine2,
    postalCode: row.postalCode,
    city: row.city,
    country: row.country,
    email: row.email,
    vatNumber: row.vatNumber,
  };
}

const QUOTE_SELECT = {
  id: true,
  clientId: true,
  number: true,
  issueDate: true,
  expiryDate: true,
  saleType: true,
  status: true,
  currency: true,
  sellerSnapshot: true,
  clientSnapshot: true,
  specialMention: true,
  latePenalties: true,
  recoveryFee: true,
  discountText: true,
  paymentMethod: true,
  paymentAccountId: true,
  paymentAccountSnapshot: true,
  createdAt: true,
  updatedAt: true,
  lines: {
    select: {
      id: true,
      position: true,
      name: true,
      description: true,
      quantity: true,
      unit: true,
      customUnit: true,
      unitPriceHT: true,
      vatRate: true,
      discountKind: true,
      discountValue: true,
    },
    orderBy: { position: "asc" },
  },
} as const;

type QuoteRow = {
  id: string;
  clientId: string;
  number: string;
  issueDate: Date;
  expiryDate: Date;
  saleType: string;
  status: string;
  currency: string;
  sellerSnapshot: unknown;
  clientSnapshot: unknown;
  specialMention: string | null;
  latePenalties: string | null;
  recoveryFee: Decimal;
  discountText: string | null;
  paymentMethod: string;
  paymentAccountId: string | null;
  paymentAccountSnapshot: unknown;
  createdAt: Date;
  updatedAt: Date;
  lines: {
    id: string;
    position: number;
    name: string;
    description: string[];
    quantity: Decimal;
    unit: string;
    customUnit: string | null;
    unitPriceHT: Decimal;
    vatRate: Decimal;
    discountKind: string;
    discountValue: Decimal;
  }[];
};

function toQuoteRecord(row: QuoteRow): QuoteRecord {
  const sellerSnapshot = readSellerSnapshot(row.sellerSnapshot);

  return {
    id: row.id,
    clientId: row.clientId,
    number: row.number,
    issueDate: row.issueDate,
    expiryDate: row.expiryDate,
    saleType: row.saleType as QuoteSaleType,
    status: row.status as QuoteStatus,
    currency: assertCurrency(row.currency),
    sellerSnapshot,
    clientSnapshot: readClientSnapshot(row.clientSnapshot),
    specialMention: row.specialMention,
    latePenalties: row.latePenalties,
    recoveryFee: new Decimal(row.recoveryFee.toString()),
    discountText: row.discountText,
    paymentMethod: row.paymentMethod as QuotePaymentMethod,
    paymentAccountId: row.paymentAccountId,
    // A quote issued before payment accounts existed still prints its seller's bank
    // block: it becomes the quote's effective account, without writing anything.
    paymentAccount:
      readPaymentAccountSnapshot(row.paymentAccountSnapshot) ??
      legacyPaymentAccountOf(sellerSnapshot),
    lines: row.lines.map((line) => ({
      id: line.id,
      position: line.position,
      name: line.name,
      description: line.description,
      quantity: new Decimal(line.quantity.toString()),
      unit: line.unit as QuoteUnit,
      customUnit: line.customUnit,
      unitPriceHT: new Decimal(line.unitPriceHT.toString()),
      vatRate: new Decimal(line.vatRate.toString()),
      discountKind: line.discountKind as QuoteDiscountKind,
      discountValue: new Decimal(line.discountValue.toString()),
    })),
  };
}

/** The seller settings of the workspace, or null before the first save. */
export async function getSellerSetting(
  workspaceId: string,
): Promise<SellerSettingRecord | null> {
  const row = await getPrisma().sellerSetting.findUnique({
    where: { workspaceId },
    select: SELLER_SELECT,
  });

  return row ? toSellerSettingRecord(row) : null;
}

function decimalString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && "toFixed" in value) {
    return (value as Decimal).toFixed(2);
  }

  return null;
}

/** The validated seller form, written as the workspace's single settings row. */
export async function updateSellerSetting(
  workspaceId: string,
  input: ValidatedSellerSettingInput & { counterYear: number },
): Promise<SellerSettingRecord> {
  const data = {
    name: input.name,
    legalForm: input.legalForm,
    shareCapital: decimalString(input.shareCapital),
    siren: input.siren,
    vatNumber: input.vatNumber,
    email: input.email,
    phone: input.phone,
    addressLine1: input.addressLine1,
    addressLine2: input.addressLine2,
    postalCode: input.postalCode,
    city: input.city,
    country: input.country ?? "France",
    logoDataUrl: input.logoDataUrl,
    defaultPaymentMethod: input.defaultPaymentMethod,
    defaultPaymentAccountId: input.defaultPaymentAccountId,
    defaultSpecialMention: input.defaultSpecialMention,
    defaultLatePenalties: input.defaultLatePenalties,
    defaultRecoveryFee: decimalString(input.defaultRecoveryFee) ?? "40.00",
    defaultDiscountText: input.defaultDiscountText,
    numberPrefix: input.numberPrefix ?? "",
    numberPattern: input.numberPattern,
    counter: input.counter,
    counterYear: input.counterYear,
    resetYearly: input.resetYearly,
  };

  const row = await getPrisma().sellerSetting.upsert({
    where: { workspaceId },
    create: { workspaceId, ...data },
    update: data,
    select: SELLER_SELECT,
  });

  return toSellerSettingRecord(row);
}

const PAYMENT_ACCOUNT_SELECT = {
  id: true,
  label: true,
  bankName: true,
  iban: true,
  bic: true,
} as const;

type PaymentAccountRow = {
  id: string;
  label: string;
  bankName: string | null;
  iban: string | null;
  bic: string | null;
};

function toPaymentAccountRecord(row: PaymentAccountRow): PaymentAccountRecord {
  return {
    id: row.id,
    label: row.label,
    bankName: row.bankName,
    iban: row.iban,
    bic: row.bic,
  };
}

/** Every selectable bank account of the workspace, by label. */
export async function listPaymentAccounts(
  workspaceId: string,
): Promise<PaymentAccountRecord[]> {
  const rows = await getPrisma().paymentAccount.findMany({
    where: { workspaceId },
    select: PAYMENT_ACCOUNT_SELECT,
    orderBy: { label: "asc" },
  });

  return rows.map(toPaymentAccountRecord);
}

/** One account by identifier, workspace-scoped. */
export async function findPaymentAccount(
  workspaceId: string,
  accountId: string,
): Promise<PaymentAccountRecord | null> {
  const row = await getPrisma().paymentAccount.findFirst({
    where: { id: accountId, workspaceId },
    select: PAYMENT_ACCOUNT_SELECT,
  });

  return row ? toPaymentAccountRecord(row) : null;
}

export async function createPaymentAccount(
  input: PaymentAccountWriteInput & { workspaceId: string },
): Promise<{ id: string }> {
  return getPrisma().paymentAccount.create({
    data: {
      workspaceId: input.workspaceId,
      label: input.label,
      bankName: input.bankName,
      iban: input.iban,
      bic: input.bic,
    },
    select: { id: true },
  });
}

export async function updatePaymentAccount(
  workspaceId: string,
  accountId: string,
  input: PaymentAccountWriteInput,
): Promise<boolean> {
  const { count } = await getPrisma().paymentAccount.updateMany({
    where: { id: accountId, workspaceId },
    data: {
      label: input.label,
      bankName: input.bankName,
      iban: input.iban,
      bic: input.bic,
    },
  });

  return count === 1;
}

/** Quotes keep their account snapshot; the FK is set null by the database. */
export async function deletePaymentAccount(
  workspaceId: string,
  accountId: string,
): Promise<boolean> {
  const { count } = await getPrisma().paymentAccount.deleteMany({
    where: { id: accountId, workspaceId },
  });

  return count === 1;
}

function toPaymentAccountSnapshot(row: PaymentAccountRow): PaymentAccountSnapshot {
  return {
    label: row.label,
    bankName: row.bankName,
    iban: row.iban,
    bic: row.bic,
  };
}

/** Every quote of the workspace, newest issue first, with its lines. */
export async function listQuotes(workspaceId: string): Promise<QuoteRecord[]> {
  const rows = await getPrisma().quote.findMany({
    where: { workspaceId },
    select: QUOTE_SELECT,
    orderBy: [{ issueDate: "desc" }, { createdAt: "desc" }],
  });

  return rows.map(toQuoteRecord);
}

/** One quote by identifier, workspace-scoped. */
export async function findQuote(
  workspaceId: string,
  quoteId: string,
): Promise<QuoteRecord | null> {
  const row = await getPrisma().quote.findFirst({
    where: { id: quoteId, workspaceId },
    select: QUOTE_SELECT,
  });

  return row ? toQuoteRecord(row) : null;
}

export type QuoteWriteInput = {
  workspaceId: string;
  clientId: string;
  /** Null or empty allocates the next number inside the creation transaction. */
  number: string | null;
  issueDate: Date;
  expiryDate: Date;
  saleType: QuoteSaleType;
  status: QuoteStatus;
  specialMention: string | null;
  latePenalties: string | null;
  recoveryFee: Decimal;
  discountText: string | null;
  paymentMethod: QuotePaymentMethod;
  paymentAccountId: string | null;
  lines: readonly {
    name: string;
    description: string[];
    quantity: Decimal;
    unit: QuoteUnit;
    customUnit: string | null;
    unitPriceHT: Decimal;
    vatRate: number;
    discountKind: QuoteDiscountKind;
    discountValue: Decimal;
  }[];
  /** A manual number ahead of the counter; the counter moves up to it. */
  counterAdvance: number | null;
};

export type QuoteWriteOutcome =
  | { status: "ok"; id: string; number: string }
  | { status: "client_not_found" }
  | { status: "account_not_found" }
  | { status: "settings_missing" };

/** Allocates the next sequence atomically and resets it when the year changes. */
async function allocateQuoteSequence(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  year: number,
): Promise<number> {
  const rows = await tx.$queryRaw<{ counter: number }[]>`
    UPDATE "SellerSetting"
    SET "counter" = CASE
        WHEN "resetYearly" AND ("counterYear" IS DISTINCT FROM ${year}) THEN 1
        ELSE "counter" + 1
      END,
      "counterYear" = ${year},
      "updatedAt" = now()
    WHERE "workspaceId" = ${workspaceId}
    RETURNING "counter"
  `;

  return rows[0].counter;
}

/** Moves the counter up to a manually typed sequence, never down. */
async function advanceQuoteCounter(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  year: number,
  sequence: number,
): Promise<void> {
  await tx.$queryRaw`
    UPDATE "SellerSetting"
    SET "counter" = GREATEST(
        CASE
          WHEN "resetYearly" AND ("counterYear" IS DISTINCT FROM ${year}) THEN 0
          ELSE "counter"
        END,
        ${sequence}
      ),
      "counterYear" = ${year},
      "updatedAt" = now()
    WHERE "workspaceId" = ${workspaceId}
  `;
}

function lineCreateData(
  lines: QuoteWriteInput["lines"],
): {
  position: number;
  name: string;
  description: string[];
  quantity: string;
  unit: QuoteUnit;
  customUnit: string | null;
  unitPriceHT: string;
  vatRate: string;
  discountKind: QuoteDiscountKind;
  discountValue: string;
}[] {
  return lines.map((line, index) => ({
    position: index,
    name: line.name,
    description: line.description,
    quantity: line.quantity.toFixed(3),
    unit: line.unit,
    customUnit: line.customUnit,
    unitPriceHT: line.unitPriceHT.toFixed(2),
    vatRate: String(line.vatRate),
    discountKind: line.discountKind,
    discountValue: line.discountValue.toFixed(2),
  }));
}

/**
 * Creates a quote with its lines. The seller and client blocks are copied now, so the
 * document stays exactly what was issued even if the settings or the client change.
 */
export async function createQuote(
  input: QuoteWriteInput,
): Promise<QuoteWriteOutcome> {
  const prisma = getPrisma();
  const client = await prisma.client.findFirst({
    where: { id: input.clientId, workspaceId: input.workspaceId },
    select: CLIENT_SNAPSHOT_SELECT,
  });

  if (!client) {
    return { status: "client_not_found" };
  }

  const settingRow = await prisma.sellerSetting.findUnique({
    where: { workspaceId: input.workspaceId },
    select: SELLER_SELECT,
  });
  if (!settingRow) {
    return { status: "settings_missing" };
  }

  const setting = toSellerSettingRecord(settingRow);
  const sellerSnapshot = toSellerSnapshot(setting);
  const year = input.issueDate.getUTCFullYear();
  const month = input.issueDate.getUTCMonth() + 1;

  const paymentAccount = input.paymentAccountId
    ? await prisma.paymentAccount.findFirst({
        where: { id: input.paymentAccountId, workspaceId: input.workspaceId },
        select: PAYMENT_ACCOUNT_SELECT,
      })
    : null;
  if (input.paymentAccountId && !paymentAccount) {
    return { status: "account_not_found" };
  }

  const created = await prisma.$transaction(async (tx) => {
    const sequence =
      input.number === null
        ? await allocateQuoteSequence(tx, input.workspaceId, year)
        : null;
    const number =
      input.number ??
      formatNumberFromSetting(setting, year, month, sequence as number);

    const quote = await tx.quote.create({
      data: {
        workspaceId: input.workspaceId,
        clientId: input.clientId,
        number,
        issueDate: input.issueDate,
        expiryDate: input.expiryDate,
        saleType: input.saleType,
        status: input.status,
        currency: "EUR",
        sellerSnapshot: JSON.parse(
          JSON.stringify(sellerSnapshot),
        ) as Prisma.InputJsonValue,
        clientSnapshot: JSON.parse(
          JSON.stringify(toClientSnapshot(client)),
        ) as Prisma.InputJsonValue,
        specialMention: input.specialMention,
        latePenalties: input.latePenalties,
        recoveryFee: input.recoveryFee.toFixed(2),
        discountText: input.discountText,
        paymentMethod: input.paymentMethod,
        paymentAccountId: paymentAccount?.id ?? null,
        paymentAccountSnapshot: paymentAccount
          ? (JSON.parse(
              JSON.stringify(toPaymentAccountSnapshot(paymentAccount)),
            ) as Prisma.InputJsonValue)
          : Prisma.DbNull,
        lines: { create: lineCreateData(input.lines) },
      },
      select: { id: true, number: true },
    });

    if (input.counterAdvance !== null) {
      await advanceQuoteCounter(
        tx,
        input.workspaceId,
        year,
        input.counterAdvance,
      );
    }

    return quote;
  });

  return { status: "ok", id: created.id, number: created.number };
}

function formatNumberFromSetting(
  setting: SellerSettingRecord,
  year: number,
  month: number,
  sequence: number,
): string {
  const pattern =
    numberPatternError(setting.numberPattern) === null
      ? setting.numberPattern
      : "{PREFIX}-{YYYY}-{SEQ:4}";

  return formatQuoteNumber(pattern, {
    prefix: setting.numberPrefix,
    year,
    month,
    sequence,
  });
}

export type QuoteUpdateInput = Omit<QuoteWriteInput, "counterAdvance"> & {
  id: string;
  counterAdvance: number | null;
};

export type QuoteUpdateOutcome =
  | { status: "ok"; number: string }
  | { status: "not_found" }
  | { status: "client_not_found" }
  | { status: "account_not_found" };

/**
 * Replaces a quote's mutable fields and its lines in one transaction.
 *
 * The seller snapshot is deliberately left untouched: it describes the document as it
 * was issued. The client snapshot follows the selected client only when that selection
 * changes.
 */
export async function updateQuote(
  input: QuoteUpdateInput,
): Promise<QuoteUpdateOutcome> {
  const prisma = getPrisma();
  const existing = await prisma.quote.findFirst({
    where: { id: input.id, workspaceId: input.workspaceId },
    select: { clientId: true, number: true },
  });

  if (!existing) {
    return { status: "not_found" };
  }

  let clientSnapshot: ClientSnapshot | null = null;
  if (input.clientId !== existing.clientId) {
    const client = await prisma.client.findFirst({
      where: { id: input.clientId, workspaceId: input.workspaceId },
      select: CLIENT_SNAPSHOT_SELECT,
    });
    if (!client) {
      return { status: "client_not_found" };
    }
    clientSnapshot = toClientSnapshot(client);
  }

  const year = input.issueDate.getUTCFullYear();
  const number = input.number ?? existing.number;

  const paymentAccount = input.paymentAccountId
    ? await prisma.paymentAccount.findFirst({
        where: { id: input.paymentAccountId, workspaceId: input.workspaceId },
        select: PAYMENT_ACCOUNT_SELECT,
      })
    : null;
  if (input.paymentAccountId && !paymentAccount) {
    return { status: "account_not_found" };
  }

  await prisma.$transaction(async (tx) => {
    await tx.quote.update({
      where: { id: input.id },
      data: {
        clientId: input.clientId,
        number,
        issueDate: input.issueDate,
        expiryDate: input.expiryDate,
        saleType: input.saleType,
        status: input.status,
        ...(clientSnapshot
          ? {
              clientSnapshot: JSON.parse(
                JSON.stringify(clientSnapshot),
              ) as Prisma.InputJsonValue,
            }
          : {}),
        specialMention: input.specialMention,
        latePenalties: input.latePenalties,
        recoveryFee: input.recoveryFee.toFixed(2),
        discountText: input.discountText,
        paymentMethod: input.paymentMethod,
        paymentAccountId: paymentAccount?.id ?? null,
        paymentAccountSnapshot: paymentAccount
          ? (JSON.parse(
              JSON.stringify(toPaymentAccountSnapshot(paymentAccount)),
            ) as Prisma.InputJsonValue)
          : Prisma.DbNull,
        lines: {
          deleteMany: {},
          create: lineCreateData(input.lines),
        },
      },
    });

    if (input.counterAdvance !== null) {
      await advanceQuoteCounter(tx, input.workspaceId, year, input.counterAdvance);
    }
  });

  return { status: "ok", number };
}

/** Deletes one quote and (by cascade) its lines. */
export async function deleteQuote(
  workspaceId: string,
  quoteId: string,
): Promise<boolean> {
  const { count } = await getPrisma().quote.deleteMany({
    where: { id: quoteId, workspaceId },
  });

  return count === 1;
}

export type QuoteDuplicateInput = {
  workspaceId: string;
  id: string;
  issueDate: Date;
  expiryDate: Date;
};

export type QuoteDuplicateOutcome =
  | { status: "ok"; id: string; number: string }
  | { status: "not_found" }
  | { status: "settings_missing" };

/** Copies a quote into a fresh draft with a newly allocated number. */
export async function duplicateQuote(
  input: QuoteDuplicateInput,
): Promise<QuoteDuplicateOutcome> {
  const prisma = getPrisma();
  const source = await prisma.quote.findFirst({
    where: { id: input.id, workspaceId: input.workspaceId },
    select: QUOTE_SELECT,
  });
  if (!source) {
    return { status: "not_found" };
  }

  const settingRow = await prisma.sellerSetting.findUnique({
    where: { workspaceId: input.workspaceId },
    select: SELLER_SELECT,
  });
  if (!settingRow) {
    return { status: "settings_missing" };
  }
  const setting = toSellerSettingRecord(settingRow);
  const year = input.issueDate.getUTCFullYear();
  const month = input.issueDate.getUTCMonth() + 1;

  const created = await prisma.$transaction(async (tx) => {
    const sequence = await allocateQuoteSequence(tx, input.workspaceId, year);
    const number = formatNumberFromSetting(setting, year, month, sequence);

    return tx.quote.create({
      data: {
        workspaceId: input.workspaceId,
        clientId: source.clientId,
        number,
        issueDate: input.issueDate,
        expiryDate: input.expiryDate,
        saleType: source.saleType as QuoteSaleType,
        status: "BROUILLON",
        currency: source.currency,
        sellerSnapshot: source.sellerSnapshot as Prisma.InputJsonValue,
        clientSnapshot: source.clientSnapshot as Prisma.InputJsonValue,
        specialMention: source.specialMention,
        latePenalties: source.latePenalties,
        recoveryFee: source.recoveryFee.toFixed(2),
        discountText: source.discountText,
        paymentMethod: source.paymentMethod as QuotePaymentMethod,
        paymentAccountId: source.paymentAccountId,
        paymentAccountSnapshot:
          source.paymentAccountSnapshot === null
            ? Prisma.DbNull
            : (source.paymentAccountSnapshot as Prisma.InputJsonValue),
        lines: {
          create: lineCreateData(
            source.lines.map((line) => ({
              name: line.name,
              description: line.description,
              quantity: line.quantity,
              unit: line.unit as QuoteUnit,
              customUnit: line.customUnit,
              unitPriceHT: line.unitPriceHT,
              vatRate: Number(line.vatRate.toString()),
              discountKind: line.discountKind as QuoteDiscountKind,
              discountValue: line.discountValue,
            })),
          ),
        },
      },
      select: { id: true, number: true },
    });
  });

  return { status: "ok", id: created.id, number: created.number };
}

/** Changes only the lifecycle status of one quote. */
export async function setQuoteStatus(
  workspaceId: string,
  quoteId: string,
  status: QuoteStatus,
): Promise<boolean> {
  const { count } = await getPrisma().quote.updateMany({
    where: { id: quoteId, workspaceId },
    data: { status },
  });

  return count === 1;
}

export type BusinessTransferImport = {
  clientsCreated: number;
  clientsUpdated: number;
  quotesCreated: number;
  quotesSkipped: number;
};

/**
 * Imports a JSON backup. Additive: existing clients are updated by name, existing quote
 * numbers are skipped, and nothing is deleted. The seller settings are replaced because
 * they are a single configuration row.
 */
export async function importBusinessTransfer(
  workspaceId: string,
  payload: BusinessTransfer,
): Promise<BusinessTransferImport> {
  const prisma = getPrisma();
  // Owner-scoping invariant: the first query is workspace-scoped before the payload is
  // even read.
  await prisma.client.findFirst({ where: { workspaceId }, select: { id: true } });

  const defaults = payload.seller.defaults;
  const year = todayDateOnly().getUTCFullYear();

  return prisma.$transaction(async (tx) => {
    await tx.sellerSetting.upsert({
      where: { workspaceId },
      create: {
        workspaceId,
        name: payload.seller.name,
        legalForm: payload.seller.legalForm,
        shareCapital: payload.seller.shareCapital,
        siren: payload.seller.siren,
        vatNumber: payload.seller.vatNumber,
        email: payload.seller.email,
        phone: payload.seller.phone,
        addressLine1: payload.seller.addressLine1,
        addressLine2: payload.seller.addressLine2,
        postalCode: payload.seller.postalCode,
        city: payload.seller.city,
        country: payload.seller.country || "France",
        logoDataUrl: payload.seller.logoDataUrl,
        bankName: payload.seller.bankName,
        iban: payload.seller.iban,
        bic: payload.seller.bic,
        defaultSpecialMention: defaults.specialMention,
        defaultLatePenalties: defaults.latePenalties,
        defaultRecoveryFee: defaults.recoveryFee,
        defaultDiscountText: defaults.discountText,
        numberPrefix: defaults.numberPrefix,
        numberPattern: defaults.numberPattern,
        counter: defaults.counter,
        counterYear: defaults.counterYear,
        resetYearly: defaults.resetYearly,
        defaultPaymentMethod: defaults.defaultPaymentMethod,
      },
      update: {
        name: payload.seller.name,
        legalForm: payload.seller.legalForm,
        shareCapital: payload.seller.shareCapital,
        siren: payload.seller.siren,
        vatNumber: payload.seller.vatNumber,
        email: payload.seller.email,
        phone: payload.seller.phone,
        addressLine1: payload.seller.addressLine1,
        addressLine2: payload.seller.addressLine2,
        postalCode: payload.seller.postalCode,
        city: payload.seller.city,
        country: payload.seller.country || "France",
        logoDataUrl: payload.seller.logoDataUrl,
        bankName: payload.seller.bankName,
        iban: payload.seller.iban,
        bic: payload.seller.bic,
        defaultSpecialMention: defaults.specialMention,
        defaultLatePenalties: defaults.latePenalties,
        defaultRecoveryFee: defaults.recoveryFee,
        defaultDiscountText: defaults.discountText,
        numberPrefix: defaults.numberPrefix,
        numberPattern: defaults.numberPattern,
        counter: defaults.counter,
        counterYear: defaults.counterYear,
        resetYearly: defaults.resetYearly,
        defaultPaymentMethod: defaults.defaultPaymentMethod,
      },
    });

    const existingAccounts = await tx.paymentAccount.findMany({
      where: { workspaceId },
      select: { id: true, label: true },
    });
    const accountsByLabel = new Map(
      existingAccounts.map((account) => [account.label, account.id]),
    );
    for (const account of payload.paymentAccounts) {
      const existingId = accountsByLabel.get(account.label);
      if (existingId) {
        await tx.paymentAccount.update({
          where: { id: existingId },
          data: {
            bankName: account.bankName,
            iban: account.iban,
            bic: account.bic,
          },
        });
      } else {
        const created = await tx.paymentAccount.create({
          data: {
            workspaceId,
            label: account.label,
            bankName: account.bankName,
            iban: account.iban,
            bic: account.bic,
          },
          select: { id: true },
        });
        accountsByLabel.set(account.label, created.id);
      }
    }

    // A legacy export carries a single bank block: it becomes the first account.
    let legacyAccountLabel: string | null = null;
    if (accountsByLabel.size === 0 && (payload.seller.bankName || payload.seller.iban || payload.seller.bic)) {
      const created = await tx.paymentAccount.create({
        data: {
          workspaceId,
          label: "Compte principal",
          bankName: payload.seller.bankName,
          iban: payload.seller.iban,
          bic: payload.seller.bic,
        },
        select: { id: true },
      });
      accountsByLabel.set("Compte principal", created.id);
      legacyAccountLabel = "Compte principal";
    }

    const defaultLabel =
      defaults.defaultPaymentAccountLabel ?? legacyAccountLabel;
    const defaultAccountId = defaultLabel
      ? (accountsByLabel.get(defaultLabel) ?? null)
      : null;
    if (defaultAccountId) {
      await tx.sellerSetting.update({
        where: { workspaceId },
        data: { defaultPaymentAccountId: defaultAccountId },
      });
    }

    const existingClients = await tx.client.findMany({
      where: { workspaceId },
      select: { id: true, name: true },
    });
    const clientsByName = new Map(existingClients.map((client) => [client.name, client.id]));

    let clientsCreated = 0;
    let clientsUpdated = 0;
    for (const client of payload.clients) {
      const existingId = clientsByName.get(client.name);
      if (existingId) {
        await tx.client.update({
          where: { id: existingId },
          data: {
            contactName: client.contactName,
            email: client.email,
            notes: client.notes,
            legalId: client.legalId,
            addressLine1: client.addressLine1,
            addressLine2: client.addressLine2,
            postalCode: client.postalCode,
            city: client.city,
            country: client.country || "France",
            vatNumber: client.vatNumber,
          },
        });
        clientsUpdated += 1;
      } else {
        const created = await tx.client.create({
          data: {
            workspaceId,
            name: client.name,
            contactName: client.contactName,
            email: client.email,
            notes: client.notes,
            legalId: client.legalId,
            addressLine1: client.addressLine1,
            addressLine2: client.addressLine2,
            postalCode: client.postalCode,
            city: client.city,
            country: client.country || "France",
            vatNumber: client.vatNumber,
          },
          select: { id: true },
        });
        clientsByName.set(client.name, created.id);
        clientsCreated += 1;
      }
    }

    let quotesCreated = 0;
    let quotesSkipped = 0;
    for (const quote of payload.quotes) {
      const exists = await tx.quote.findFirst({
        where: { workspaceId, number: quote.number },
        select: { id: true },
      });
      if (exists) {
        quotesSkipped += 1;
        continue;
      }

      let clientId = clientsByName.get(quote.clientSnapshot.name);
      if (!clientId) {
        const created = await tx.client.create({
          data: {
            workspaceId,
            name: quote.clientSnapshot.name,
            contactName: quote.clientSnapshot.contactName,
            email: quote.clientSnapshot.email,
            legalId: quote.clientSnapshot.legalId,
            addressLine1: quote.clientSnapshot.addressLine1,
            addressLine2: quote.clientSnapshot.addressLine2,
            postalCode: quote.clientSnapshot.postalCode,
            city: quote.clientSnapshot.city,
            country: quote.clientSnapshot.country || "France",
            vatNumber: quote.clientSnapshot.vatNumber,
          },
          select: { id: true },
        });
        clientId = created.id;
        clientsByName.set(quote.clientSnapshot.name, created.id);
        clientsCreated += 1;
      }

      let paymentAccountId: string | null = null;
      if (quote.paymentAccount) {
        let accountId = accountsByLabel.get(quote.paymentAccount.label);
        if (!accountId) {
          const created = await tx.paymentAccount.create({
            data: {
              workspaceId,
              label: quote.paymentAccount.label,
              bankName: quote.paymentAccount.bankName,
              iban: quote.paymentAccount.iban,
              bic: quote.paymentAccount.bic,
            },
            select: { id: true },
          });
          accountId = created.id;
          accountsByLabel.set(quote.paymentAccount.label, created.id);
        }
        paymentAccountId = accountId;
      }

      await tx.quote.create({
        data: {
          workspaceId,
          clientId,
          number: quote.number,
          issueDate: new Date(`${quote.issueDate}T00:00:00.000Z`),
          expiryDate: new Date(`${quote.expiryDate}T00:00:00.000Z`),
          saleType: quote.saleType,
          status: quote.status,
          currency: "EUR",
          sellerSnapshot: quote.sellerSnapshot as Prisma.InputJsonValue,
          clientSnapshot: quote.clientSnapshot as Prisma.InputJsonValue,
          specialMention: quote.specialMention,
          latePenalties: quote.latePenalties,
          recoveryFee: quote.recoveryFee,
          discountText: quote.discountText,
          paymentMethod: quote.paymentMethod,
          paymentAccountId,
          paymentAccountSnapshot: quote.paymentAccount
            ? (JSON.parse(
                JSON.stringify(quote.paymentAccount),
              ) as Prisma.InputJsonValue)
            : Prisma.DbNull,
          lines: {
            create: quote.lines.map((line, index) => ({
              position: index,
              name: line.name,
              description: line.description,
              quantity: line.quantity,
              unit: line.unit,
              customUnit: line.customUnit,
              unitPriceHT: line.unitPriceHT,
              vatRate: line.vatRate,
              discountKind: line.discountKind,
              discountValue: line.discountValue,
            })),
          },
        },
      });
      quotesCreated += 1;
    }

    // An imported quote may carry a sequence ahead of the imported counter.
    const numbering = {
      prefix: defaults.numberPrefix,
      pattern: defaults.numberPattern,
      counter: defaults.counter,
      counterYear: defaults.counterYear,
      resetYearly: defaults.resetYearly,
    };
    let highest = 0;
    for (const quote of payload.quotes) {
      const parsed = parseQuoteNumber(numbering, quote.number);
      if (
        parsed &&
        (parsed.year === null || parsed.year === year || !defaults.resetYearly)
      ) {
        highest = Math.max(highest, parsed.sequence);
      }
    }
    if (highest > 0) {
      await advanceQuoteCounter(tx, workspaceId, year, highest);
    }

    return { clientsCreated, clientsUpdated, quotesCreated, quotesSkipped };
  });
}

export type QuoteSeedOutcome = {
  quotesCreated: number;
  clientsCreated: number;
  sellerCreated: boolean;
};

/**
 * Seeds a quote payload, only for rows that do not exist yet.
 *
 * Unlike the JSON import, the seed never overwrites the seller settings or a client:
 * the workspace's own configuration and corrections win. A quote number already
 * present is skipped, so running the seed twice adds nothing.
 */
export async function ensureQuoteSeed(
  workspaceId: string,
  payload: BusinessTransfer,
): Promise<QuoteSeedOutcome> {
  const prisma = getPrisma();
  const existingSeller = await prisma.sellerSetting.findUnique({
    where: { workspaceId },
    select: { workspaceId: true, defaultPaymentAccountId: true },
  });

  return prisma.$transaction(async (tx) => {
    let sellerCreated = false;
    if (!existingSeller) {
      const defaults = payload.seller.defaults;
      await tx.sellerSetting.create({
        data: {
          workspaceId,
          name: payload.seller.name,
          legalForm: payload.seller.legalForm,
          shareCapital: payload.seller.shareCapital,
          siren: payload.seller.siren,
          vatNumber: payload.seller.vatNumber,
          email: payload.seller.email,
          phone: payload.seller.phone,
          addressLine1: payload.seller.addressLine1,
          addressLine2: payload.seller.addressLine2,
          postalCode: payload.seller.postalCode,
          city: payload.seller.city,
          country: payload.seller.country || "France",
          logoDataUrl: payload.seller.logoDataUrl,
          bankName: payload.seller.bankName,
          iban: payload.seller.iban,
          bic: payload.seller.bic,
          defaultSpecialMention: defaults.specialMention,
          defaultLatePenalties: defaults.latePenalties,
          defaultRecoveryFee: defaults.recoveryFee,
          defaultDiscountText: defaults.discountText,
          numberPrefix: defaults.numberPrefix,
          numberPattern: defaults.numberPattern,
          counter: defaults.counter,
          counterYear: defaults.counterYear,
          resetYearly: defaults.resetYearly,
          defaultPaymentMethod: defaults.defaultPaymentMethod,
        },
      });
      sellerCreated = true;
    }

    const existingAccounts = await tx.paymentAccount.findMany({
      where: { workspaceId },
      select: { id: true, label: true },
    });
    const accountsByLabel = new Map(
      existingAccounts.map((account) => [account.label, account.id]),
    );
    for (const account of payload.paymentAccounts) {
      if (accountsByLabel.has(account.label)) {
        continue;
      }
      const created = await tx.paymentAccount.create({
        data: {
          workspaceId,
          label: account.label,
          bankName: account.bankName,
          iban: account.iban,
          bic: account.bic,
        },
        select: { id: true },
      });
      accountsByLabel.set(account.label, created.id);
    }
    if (
      accountsByLabel.size === 0 &&
      (payload.seller.bankName || payload.seller.iban || payload.seller.bic)
    ) {
      const created = await tx.paymentAccount.create({
        data: {
          workspaceId,
          label: "Compte principal",
          bankName: payload.seller.bankName,
          iban: payload.seller.iban,
          bic: payload.seller.bic,
        },
        select: { id: true },
      });
      accountsByLabel.set("Compte principal", created.id);
    }

    const defaultLabel =
      payload.seller.defaults.defaultPaymentAccountLabel ?? "Compte principal";
    const defaultAccountId = accountsByLabel.get(defaultLabel) ?? null;
    if (defaultAccountId && existingSeller?.defaultPaymentAccountId === null) {
      await tx.sellerSetting.update({
        where: { workspaceId },
        data: { defaultPaymentAccountId: defaultAccountId },
      });
    }
    if (defaultAccountId && sellerCreated) {
      await tx.sellerSetting.update({
        where: { workspaceId },
        data: { defaultPaymentAccountId: defaultAccountId },
      });
    }

    const existingClients = await tx.client.findMany({
      where: { workspaceId },
      select: { id: true, name: true },
    });
    const clientsByName = new Map(
      existingClients.map((client) => [client.name, client.id]),
    );

    let clientsCreated = 0;
    for (const client of payload.clients) {
      if (clientsByName.has(client.name)) {
        continue;
      }
      const created = await tx.client.create({
        data: {
          workspaceId,
          name: client.name,
          contactName: client.contactName,
          email: client.email,
          notes: client.notes,
          legalId: client.legalId,
          addressLine1: client.addressLine1,
          addressLine2: client.addressLine2,
          postalCode: client.postalCode,
          city: client.city,
          country: client.country || "France",
          vatNumber: client.vatNumber,
        },
        select: { id: true },
      });
      clientsByName.set(client.name, created.id);
      clientsCreated += 1;
    }

    let quotesCreated = 0;
    for (const quote of payload.quotes) {
      const exists = await tx.quote.findFirst({
        where: { workspaceId, number: quote.number },
        select: { id: true },
      });
      if (exists) {
        continue;
      }

      let clientId = clientsByName.get(quote.clientSnapshot.name);
      if (!clientId) {
        const created = await tx.client.create({
          data: {
            workspaceId,
            name: quote.clientSnapshot.name,
            contactName: quote.clientSnapshot.contactName,
            email: quote.clientSnapshot.email,
            legalId: quote.clientSnapshot.legalId,
            addressLine1: quote.clientSnapshot.addressLine1,
            addressLine2: quote.clientSnapshot.addressLine2,
            postalCode: quote.clientSnapshot.postalCode,
            city: quote.clientSnapshot.city,
            country: quote.clientSnapshot.country || "France",
            vatNumber: quote.clientSnapshot.vatNumber,
          },
          select: { id: true },
        });
        clientId = created.id;
        clientsByName.set(quote.clientSnapshot.name, created.id);
        clientsCreated += 1;
      }

      let paymentAccountId: string | null = null;
      if (quote.paymentAccount) {
        let accountId = accountsByLabel.get(quote.paymentAccount.label);
        if (!accountId) {
          const created = await tx.paymentAccount.create({
            data: {
              workspaceId,
              label: quote.paymentAccount.label,
              bankName: quote.paymentAccount.bankName,
              iban: quote.paymentAccount.iban,
              bic: quote.paymentAccount.bic,
            },
            select: { id: true },
          });
          accountId = created.id;
          accountsByLabel.set(quote.paymentAccount.label, created.id);
        }
        paymentAccountId = accountId;
      }

      await tx.quote.create({
        data: {
          workspaceId,
          clientId,
          number: quote.number,
          issueDate: new Date(`${quote.issueDate}T00:00:00.000Z`),
          expiryDate: new Date(`${quote.expiryDate}T00:00:00.000Z`),
          saleType: quote.saleType,
          status: quote.status,
          currency: "EUR",
          sellerSnapshot: quote.sellerSnapshot as Prisma.InputJsonValue,
          clientSnapshot: quote.clientSnapshot as Prisma.InputJsonValue,
          specialMention: quote.specialMention,
          latePenalties: quote.latePenalties,
          recoveryFee: quote.recoveryFee,
          discountText: quote.discountText,
          paymentMethod: quote.paymentMethod,
          paymentAccountId,
          paymentAccountSnapshot: quote.paymentAccount
            ? (JSON.parse(
                JSON.stringify(quote.paymentAccount),
              ) as Prisma.InputJsonValue)
            : Prisma.DbNull,
          lines: {
            create: quote.lines.map((line, index) => ({
              position: index,
              name: line.name,
              description: line.description,
              quantity: line.quantity,
              unit: line.unit,
              customUnit: line.customUnit,
              unitPriceHT: line.unitPriceHT,
              vatRate: line.vatRate,
              discountKind: line.discountKind,
              discountValue: line.discountValue,
            })),
          },
        },
      });
      quotesCreated += 1;
    }

    return { quotesCreated, clientsCreated, sellerCreated };
  });
}
