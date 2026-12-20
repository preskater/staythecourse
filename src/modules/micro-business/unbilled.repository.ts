import {
  DEFAULT_TIME_ZONE,
  dateOnlyInTimeZone,
  isValidTimeZone,
  parseMonthKey,
} from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import { billingBehaviour, type BillingModel } from "./domain";
import { listProjectMappings } from "./mapping.repository";
import { listProjects, listRevenueDocuments } from "./repository";
import {
  unbilledWindow,
  type UnbilledAction,
  type UnbilledDecisionRecord,
  type UnbilledInputs,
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

const DAY_MS = 86_400_000;

export class UnbilledInputTooLargeError extends Error {
  constructor() {
    super(`More than ${MAX_UNBILLED_DECISIONS} decisions: the history cannot be read whole.`);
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
  const windowStart = new Date(Date.UTC(year, month - 1, 1) - DAY_MS);

  const [mappings, projects, invoiceDocuments, decisionRows, pullRequestRows] = await Promise.all([
    listProjectMappings(workspaceId),
    listProjects(workspaceId),
    listRevenueDocuments(workspaceId),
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

  if (decisionRows.length > MAX_UNBILLED_DECISIONS) {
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
      invoices: invoiceDocuments.map((document) => ({
        id: document.id,
        projectId: document.projectId,
        kind: document.kind,
        issuedOn: document.issuedOn,
        amount: document.amount,
        currency: document.currency,
      })),
      decisions,
    },
    truncated,
  };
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
