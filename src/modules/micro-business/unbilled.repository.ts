import Decimal from "decimal.js";
import {
  DEFAULT_TIME_ZONE,
  dateOnlyInTimeZone,
  isValidTimeZone,
  parseMonthKey,
} from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import { billingBehaviour, type BillingModel } from "./domain";
import { listProjectMappings } from "./mapping.repository";
import { listProjects } from "./repository";
import {
  unbilledWindow,
  type UnbilledAction,
  type UnbilledDecisionRecord,
  type UnbilledInputs,
  type UnbilledInvoiceRecord,
  type UnbilledMergedPullRequest,
} from "./unbilled";

/**
 * Reads and writes of the unbilled-work detection (M15-05), all workspace-scoped.
 *
 * Merged pull requests are bounded to the newest `MAX_UNBILLED_PRS` in the window
 * (`truncated` says the bound was hit); decisions are bounded and an over-limit read
 * throws rather than dropping history. Nothing here writes to revenue or a provider.
 */

export const MAX_UNBILLED_PRS = 5000;
export const MAX_UNBILLED_DECISIONS = 1000;
/** Invoices of the examined window read for the coverage check. */
export const MAX_UNBILLED_INVOICES = 5000;
/** Invoices read for the link select (and decision invoice labels). */
export const MAX_UNBILLED_LINK_INVOICES = 1000;

const DAY_MS = 86_400_000;

export class UnbilledInputTooLargeError extends Error {
  constructor() {
    super("Unbilled-work inputs exceed their read bound: nothing is computed on partial data.");
    this.name = "UnbilledInputTooLargeError";
  }
}

export type UnbilledSource = {
  inputs: UnbilledInputs;
  truncated: boolean;
};

export async function readUnbilledInputs(
  workspaceId: string,
  options: { asOf?: Date; timeZone?: string } = {},
): Promise<UnbilledSource> {
  const asOf =
    options && typeof options === "object" && options.asOf instanceof Date ? options.asOf : new Date();
  const timeZone =
    options && typeof options === "object" && typeof options.timeZone === "string" && isValidTimeZone(options.timeZone)
      ? options.timeZone
      : DEFAULT_TIME_ZONE;

  const prisma = getPrisma();
  const window = unbilledWindow(asOf);
  // One day of margin before the first month: the workspace time zone may start the
  // month on the previous UTC day.
  const { year, month } = parseMonthKey(window.fromMonth);
  const windowFrom = new Date(Date.UTC(year, month - 1, 1));
  const windowStart = new Date(windowFrom.getTime() - DAY_MS);

  const [mappings, projects, invoiceRows, decisionRows, pullRequestRows] = await Promise.all([
    listProjectMappings(workspaceId),
    listProjects(workspaceId),
    // Coverage only reads manual invoices of the examined window, kind INVOICE.
    prisma.revenueDocument.findMany({
      where: { workspaceId, kind: "INVOICE", issuedOn: { gte: windowFrom, lte: asOf } },
      orderBy: [{ issuedOn: "desc" }, { id: "asc" }],
      take: MAX_UNBILLED_INVOICES + 1,
      select: { id: true, projectId: true, kind: true, issuedOn: true, amount: true, currency: true },
    }),
    prisma.unbilledWorkDecision.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: MAX_UNBILLED_DECISIONS + 1,
      select: {
        id: true,
        projectId: true,
        periodMonth: true,
        action: true,
        invoiceId: true,
        reason: true,
        createdBy: true,
        createdAt: true,
      },
    }),
    prisma.pullRequestSnapshot.findMany({
      where: {
        connection: { workspaceId },
        state: "MERGED",
        mergedAt: { not: null, gte: windowStart },
      },
      orderBy: [{ mergedAt: "desc" }, { id: "asc" }],
      take: MAX_UNBILLED_PRS + 1,
      select: {
        id: true,
        repository: true,
        number: true,
        title: true,
        url: true,
        mergedAt: true,
        headBranch: true,
        files: { select: { path: true } },
      },
    }),
  ]);

  if (decisionRows.length > MAX_UNBILLED_DECISIONS || invoiceRows.length > MAX_UNBILLED_INVOICES) {
    throw new UnbilledInputTooLargeError();
  }

  const decisions: UnbilledDecisionRecord[] = decisionRows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    periodMonth: row.periodMonth.trim(),
    action: row.action as UnbilledAction,
    invoiceId: row.invoiceId,
    reason: row.reason,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }));

  const truncated = pullRequestRows.length > MAX_UNBILLED_PRS;
  const kept = truncated ? pullRequestRows.slice(0, MAX_UNBILLED_PRS) : pullRequestRows;
  const pullRequests: UnbilledMergedPullRequest[] = [];
  for (const row of kept) {
    if (row.mergedAt === null) continue;
    pullRequests.push({
      id: row.id,
      repository: row.repository,
      number: row.number,
      title: row.title,
      url: row.url,
      mergedOn: dateOnlyInTimeZone(row.mergedAt, timeZone),
      branch: row.headBranch,
      paths: row.files.map((file) => file.path),
    });
  }

  return {
    inputs: {
      projects: projects.map((project) => ({
        id: project.id,
        name: project.name,
        billingModel: project.billingModel,
        archived: project.archived,
      })),
      mappings,
      pullRequests,
      invoices: invoiceRows.map((row) => ({
        id: row.id,
        projectId: row.projectId,
        kind: row.kind as "INVOICE" | "CREDIT_NOTE",
        issuedOn: row.issuedOn,
        amount: new Decimal(row.amount.toString()),
        currency: row.currency.trim(),
      })),
      decisions,
    },
    truncated,
  };
}

/**
 * Manual invoices of the projects with findings (all dates) and of any invoice named
 * by a decision, for the link select and the decision labels. Workspace-scoped, bounded.
 */
export async function readLinkInvoices(
  workspaceId: string,
  options: { projectIds?: readonly string[]; invoiceIds?: readonly string[] } = {},
): Promise<UnbilledInvoiceRecord[]> {
  const record =
    options && typeof options === "object"
      ? (options as { projectIds?: unknown; invoiceIds?: unknown })
      : {};
  const projectIds = Array.isArray(record.projectIds)
    ? record.projectIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const invoiceIds = Array.isArray(record.invoiceIds)
    ? record.invoiceIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const or = [
    ...(projectIds.length > 0 ? [{ projectId: { in: projectIds } }] : []),
    ...(invoiceIds.length > 0 ? [{ id: { in: invoiceIds } }] : []),
  ];

  const rows = await getPrisma().revenueDocument.findMany({
    where: {
      workspaceId,
      kind: "INVOICE",
      ...(or.length > 0 ? { OR: or } : { id: { in: [] } }),
    },
    orderBy: [{ issuedOn: "desc" }, { id: "asc" }],
    take: MAX_UNBILLED_LINK_INVOICES + 1,
    select: { id: true, projectId: true, kind: true, issuedOn: true, amount: true, currency: true },
  });

  if (rows.length > MAX_UNBILLED_LINK_INVOICES) {
    throw new UnbilledInputTooLargeError();
  }

  return rows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    kind: row.kind as "INVOICE" | "CREDIT_NOTE",
    issuedOn: row.issuedOn,
    amount: new Decimal(row.amount.toString()),
    currency: row.currency.trim(),
  }));
}

export type CreateUnbilledDecisionInput = {
  workspaceId: string;
  projectId: string;
  periodMonth: string;
  action: UnbilledAction;
  invoiceId: string | null;
  reason: string | null;
  createdBy: string;
};

export type CreateUnbilledDecisionResult =
  | { status: "created"; id: string }
  | { status: "project_not_found" }
  | { status: "project_not_billable" }
  | { status: "invoice_not_found" };

/**
 * Appends one decision; the project must be billable (findings never exist for the
 * others) and a link must name a manual invoice of the same project.
 */
export async function createUnbilledDecision(
  input: CreateUnbilledDecisionInput,
): Promise<CreateUnbilledDecisionResult> {
  const prisma = getPrisma();
  const project = await prisma.project.findFirst({
    where: { id: input.projectId, workspaceId: input.workspaceId },
    select: { id: true, billingModel: true },
  });
  if (!project) return { status: "project_not_found" };
  if (!billingBehaviour(project.billingModel as BillingModel).billable) {
    return { status: "project_not_billable" };
  }

  if (input.action === "LINK_INVOICE") {
    const invoice = await prisma.revenueDocument.findFirst({
      where: {
        id: input.invoiceId ?? "",
        workspaceId: input.workspaceId,
        projectId: project.id,
        kind: "INVOICE",
      },
      select: { id: true },
    });
    if (!invoice) return { status: "invoice_not_found" };
  }

  const created = await prisma.unbilledWorkDecision.create({
    data: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      periodMonth: input.periodMonth,
      action: input.action,
      invoiceId: input.action === "LINK_INVOICE" ? input.invoiceId : null,
      reason: input.action === "DISMISS" ? input.reason : null,
      createdBy: input.createdBy,
    },
    select: { id: true },
  });

  return { status: "created", id: created.id };
}
