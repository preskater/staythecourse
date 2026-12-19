import Decimal from "decimal.js";
import { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import {
  BILLING_MATCH_DECISION_LABELS,
  describeMatchBasis,
  matchProjectByMetadata,
  suggestProjects,
  suggestionBasis,
  type BillingMatchDecision,
  type MatchingProject,
  type ProjectSuggestion,
} from "./billing-matching";
import { listProjects } from "./repository";

/**
 * Invoice-to-project matching persistence (M16-03).
 *
 * Every query is workspace-scoped. `applyBillingInvoiceMatches` auto-assigns only the
 * two exact relations (metadata `project_ref` and a credit note following its assigned
 * parent invoice) and records them as append-only decisions with a null actor.
 * Suggestions are recomputed server-side on confirm/dismiss, so a forged project id is
 * rejected instead of trusted, and a confirmation records the evidence it was based on.
 */

export const BILLING_REVIEW_LIMIT = 300;

export type BillingReviewSuggestion = ProjectSuggestion;

export type BillingReviewItem = {
  id: string;
  externalId: string;
  kind: "INVOICE" | "CREDIT_NOTE";
  number: string | null;
  customerName: string | null;
  currency: string;
  /** Exact decimal string, provider magnitude. */
  amount: string;
  status: string;
  issuedAt: Date | null;
  sourceUrl: string | null;
  projectId: string | null;
  projectName: string | null;
  projectArchived: boolean;
  suggestions: BillingReviewSuggestion[];
  match: { decision: BillingMatchDecision; label: string; detail: string; at: Date } | null;
};

export type BillingReview = {
  toReview: BillingReviewItem[];
  matched: BillingReviewItem[];
  truncated: boolean;
  limit: number;
};

export type ApplyMatchesResult = { metadataMatched: number; parentMatched: number };

type DecisionRow = {
  invoiceId: string;
  projectId: string | null;
  decision: BillingMatchDecision;
  basis: unknown;
  createdAt: Date;
};

type InvoiceRow = {
  id: string;
  connectionId: string;
  externalId: string;
  kind: "INVOICE" | "CREDIT_NOTE";
  number?: string | null;
  customerExternalId?: string | null;
  currency?: string;
  total?: Decimal | string | number;
  status?: string;
  issuedAt?: Date | null;
  projectId?: string | null;
  sourceUrl?: string | null;
  creditNoteForExternalId?: string | null;
  metadata?: unknown;
  lines?: { description: string | null }[];
};

const invoiceKey = (connectionId: string, externalId: string) => `${connectionId}|${externalId}`;

function matchingProject(project: Awaited<ReturnType<typeof listProjects>>[number]): MatchingProject {
  return {
    id: project.id,
    name: project.name,
    billingModel: project.billingModel,
    currency: project.currency,
    clientName: project.clientName,
    startDate: project.startDate,
    endDate: project.endDate,
    archived: project.archived,
  };
}

function decimalString(value: Decimal | string | number): string {
  return new Decimal(value.toString()).toFixed();
}

/**
 * Applies the exact matches to currently unassigned invoices: metadata `project_ref`
 * first, then credit notes whose parent invoice is assigned. Conditional updates keep
 * the operation idempotent and concurrency-safe; decisions are append-only.
 */
export async function applyBillingInvoiceMatches(
  workspaceId: string,
): Promise<ApplyMatchesResult> {
  const prisma = getPrisma();
  const projects = await listProjects(workspaceId);
  const unassigned = (await prisma.billingInvoice.findMany({
    where: { workspaceId, projectId: null },
    select: {
      id: true,
      connectionId: true,
      externalId: true,
      kind: true,
      creditNoteForExternalId: true,
      metadata: true,
    },
  })) as InvoiceRow[];

  type PendingAssignment = {
    invoiceId: string;
    projectId: string;
    decision: "METADATA_MATCH" | "PARENT_INVOICE";
    basis: Record<string, unknown>;
  };
  const assignments: PendingAssignment[] = [];
  const metadataByInvoice = new Map<string, string>();

  for (const invoice of unassigned) {
    const match = matchProjectByMetadata(invoice.metadata, projects);
    if (!match) continue;
    assignments.push({
      invoiceId: invoice.id,
      projectId: match.projectId,
      decision: "METADATA_MATCH",
      basis: { kind: "metadata", key: match.key, value: match.value },
    });
    metadataByInvoice.set(invoiceKey(invoice.connectionId, invoice.externalId), match.projectId);
  }

  const remainingCreditNotes = unassigned.filter(
    (invoice) =>
      invoice.kind === "CREDIT_NOTE" &&
      !metadataByInvoice.has(invoiceKey(invoice.connectionId, invoice.externalId)) &&
      typeof invoice.creditNoteForExternalId === "string" &&
      invoice.creditNoteForExternalId.length > 0,
  );

  if (remainingCreditNotes.length > 0) {
    const parentExternalIds = [
      ...new Set(remainingCreditNotes.map((invoice) => invoice.creditNoteForExternalId as string)),
    ];
    const parentRows = (await prisma.billingInvoice.findMany({
      where: {
        workspaceId,
        projectId: { not: null },
        externalId: { in: parentExternalIds },
      },
      select: { connectionId: true, externalId: true, projectId: true },
    })) as { connectionId: string; externalId: string; projectId: string | null }[];
    const parentProjects = new Map<string, string>();
    for (const parent of parentRows) {
      if (parent.projectId !== null) {
        parentProjects.set(invoiceKey(parent.connectionId, parent.externalId), parent.projectId);
      }
    }
    for (const invoice of unassigned) {
      const assigned = metadataByInvoice.get(invoiceKey(invoice.connectionId, invoice.externalId));
      if (assigned) parentProjects.set(invoiceKey(invoice.connectionId, invoice.externalId), assigned);
    }

    for (const creditNote of remainingCreditNotes) {
      const parentProject = parentProjects.get(
        invoiceKey(creditNote.connectionId, creditNote.creditNoteForExternalId as string),
      );
      if (!parentProject) continue;
      assignments.push({
        invoiceId: creditNote.id,
        projectId: parentProject,
        decision: "PARENT_INVOICE",
        basis: {
          kind: "parent_invoice",
          parentExternalId: creditNote.creditNoteForExternalId,
        },
      });
    }
  }

  if (assignments.length === 0) return { metadataMatched: 0, parentMatched: 0 };

  const applied: PendingAssignment[] = [];
  await prisma.$transaction(async (tx) => {
    for (const assignment of assignments) {
      const { count } = await tx.billingInvoice.updateMany({
        where: { id: assignment.invoiceId, workspaceId, projectId: null },
        data: { projectId: assignment.projectId },
      });
      if (count === 1) applied.push(assignment);
    }
    if (applied.length > 0) {
      await tx.billingInvoiceMatchDecision.createMany({
        data: applied.map((assignment) => ({
          workspaceId,
          invoiceId: assignment.invoiceId,
          projectId: assignment.projectId,
          decision: assignment.decision,
          basis: assignment.basis as Prisma.InputJsonValue,
          actorId: null,
        })),
        skipDuplicates: true,
      });
    }
  });

  return {
    metadataMatched: applied.filter((item) => item.decision === "METADATA_MATCH").length,
    parentMatched: applied.filter((item) => item.decision === "PARENT_INVOICE").length,
  };
}

export type ConfirmSuggestionOutcome =
  | { status: "confirmed" }
  | { status: "not_found" | "already_matched" | "not_suggested" };

export type DismissSuggestionOutcome =
  | { status: "dismissed" }
  | { status: "not_found" | "already_matched" | "not_suggested" };

async function suggestionFor(
  workspaceId: string,
  invoice: InvoiceRow,
  projectId: string,
): Promise<{ outcome: "ok"; suggestion: ProjectSuggestion } | { outcome: "not_found" | "already_matched" | "not_suggested" }> {
  const prisma = getPrisma();
  if (invoice.projectId !== null && invoice.projectId !== undefined) {
    return { outcome: "already_matched" };
  }
  const projects = (await listProjects(workspaceId)).map(matchingProject);

  let customerName: string | null = null;
  if (invoice.customerExternalId) {
    const customer = await prisma.billingCustomer.findFirst({
      where: {
        workspaceId,
        connectionId: invoice.connectionId,
        externalId: invoice.customerExternalId,
      },
      select: { name: true },
    });
    customerName = customer?.name ?? null;
  }

  const dismissals = await prisma.billingInvoiceMatchDecision.findMany({
    where: { workspaceId, invoiceId: invoice.id, decision: "DISMISS", projectId: { not: null } },
    select: { projectId: true },
  });
  const dismissedProjectIds = new Set(
    dismissals
      .map((row) => row.projectId)
      .filter((id): id is string => typeof id === "string"),
  );

  const suggestions = suggestProjects({
    invoice: {
      currency: invoice.currency ?? "",
      issuedAt: invoice.issuedAt ?? null,
      lineDescriptions: (invoice.lines ?? []).map((line) => line.description),
    },
    customerName,
    projects,
    dismissedProjectIds,
  });
  const suggestion = suggestions.find((item) => item.projectId === projectId);
  if (!suggestion) return { outcome: "not_suggested" };
  return { outcome: "ok", suggestion };
}

/** Confirms one suggested project: assigns the invoice and records the evidence. */
export async function confirmBillingSuggestion(
  workspaceId: string,
  actorId: string,
  input: { invoiceId: string; projectId: string },
): Promise<ConfirmSuggestionOutcome> {
  const prisma = getPrisma();
  const invoice = (await prisma.billingInvoice.findFirst({
    where: { id: input.invoiceId, workspaceId },
    select: {
      id: true,
      connectionId: true,
      externalId: true,
      kind: true,
      customerExternalId: true,
      currency: true,
      issuedAt: true,
      projectId: true,
      lines: { select: { description: true }, orderBy: { position: "asc" } },
    },
  })) as InvoiceRow | null;
  if (!invoice) return { status: "not_found" };

  const lookup = await suggestionFor(workspaceId, invoice, input.projectId);
  if (lookup.outcome !== "ok") return { status: lookup.outcome };

  const confirmed = await prisma.$transaction(async (tx) => {
    const { count } = await tx.billingInvoice.updateMany({
      where: { id: invoice.id, workspaceId, projectId: null },
      data: { projectId: lookup.suggestion.projectId },
    });
    if (count === 0) return false;
    await tx.billingInvoiceMatchDecision.create({
      data: {
        workspaceId,
        invoiceId: invoice.id,
        projectId: lookup.suggestion.projectId,
        decision: "CONFIRM",
        basis: suggestionBasis(lookup.suggestion) as Prisma.InputJsonValue,
        actorId,
      },
    });
    return true;
  });

  return confirmed ? { status: "confirmed" } : { status: "already_matched" };
}

/** Dismisses one suggested project; the invoice stays in review and unassigned. */
export async function dismissBillingSuggestion(
  workspaceId: string,
  actorId: string,
  input: { invoiceId: string; projectId: string },
): Promise<DismissSuggestionOutcome> {
  const prisma = getPrisma();
  const invoice = (await prisma.billingInvoice.findFirst({
    where: { id: input.invoiceId, workspaceId },
    select: {
      id: true,
      connectionId: true,
      externalId: true,
      kind: true,
      customerExternalId: true,
      currency: true,
      issuedAt: true,
      projectId: true,
      lines: { select: { description: true }, orderBy: { position: "asc" } },
    },
  })) as InvoiceRow | null;
  if (!invoice) return { status: "not_found" };

  const lookup = await suggestionFor(workspaceId, invoice, input.projectId);
  if (lookup.outcome !== "ok") return { status: lookup.outcome };

  await prisma.billingInvoiceMatchDecision.create({
    data: {
      workspaceId,
      invoiceId: invoice.id,
      projectId: lookup.suggestion.projectId,
      decision: "DISMISS",
      basis: suggestionBasis(lookup.suggestion) as Prisma.InputJsonValue,
      actorId,
    },
  });
  return { status: "dismissed" };
}

/** Loads the review list: unmatched invoices with suggestions, and matched invoices. */
export async function readBillingReview(workspaceId: string): Promise<BillingReview> {
  const prisma = getPrisma();
  const projects = await listProjects(workspaceId);
  const rows = (await prisma.billingInvoice.findMany({
    where: { workspaceId },
    orderBy: [{ issuedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: BILLING_REVIEW_LIMIT + 1,
    select: {
      id: true,
      connectionId: true,
      externalId: true,
      kind: true,
      number: true,
      customerExternalId: true,
      currency: true,
      total: true,
      status: true,
      issuedAt: true,
      projectId: true,
      sourceUrl: true,
      lines: { select: { description: true }, orderBy: { position: "asc" } },
    },
  })) as InvoiceRow[];
  const truncated = rows.length > BILLING_REVIEW_LIMIT;
  const invoices = rows.slice(0, BILLING_REVIEW_LIMIT);

  const projectById = new Map(projects.map((project) => [project.id, project]));
  const matchingProjects = projects.map(matchingProject);

  let customerNames = new Map<string, string | null>();
  const connectionIds = [...new Set(invoices.map((invoice) => invoice.connectionId))];
  const customerIds = [
    ...new Set(
      invoices
        .map((invoice) => invoice.customerExternalId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  if (connectionIds.length > 0 && customerIds.length > 0) {
    const customerRows = await prisma.billingCustomer.findMany({
      where: {
        workspaceId,
        connectionId: { in: connectionIds },
        externalId: { in: customerIds },
      },
      select: { connectionId: true, externalId: true, name: true },
    });
    customerNames = new Map(
      customerRows.map((customer) => [
        invoiceKey(customer.connectionId, customer.externalId),
        customer.name,
      ]),
    );
  }

  let decisions: DecisionRow[] = [];
  if (invoices.length > 0) {
    decisions = (await prisma.billingInvoiceMatchDecision.findMany({
      where: { workspaceId, invoiceId: { in: invoices.map((invoice) => invoice.id) } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { invoiceId: true, projectId: true, decision: true, basis: true, createdAt: true },
    })) as DecisionRow[];
  }

  const latestByInvoice = new Map<string, DecisionRow>();
  const dismissalsByInvoice = new Map<string, Set<string>>();
  for (const decision of decisions) {
    if (!latestByInvoice.has(decision.invoiceId)) latestByInvoice.set(decision.invoiceId, decision);
    if (decision.decision === "DISMISS" && decision.projectId !== null) {
      if (!dismissalsByInvoice.has(decision.invoiceId)) {
        dismissalsByInvoice.set(decision.invoiceId, new Set());
      }
      dismissalsByInvoice.get(decision.invoiceId)!.add(decision.projectId);
    }
  }

  const toReview: BillingReviewItem[] = [];
  const matched: BillingReviewItem[] = [];

  for (const invoice of invoices) {
    const project = invoice.projectId ? projectById.get(invoice.projectId) : undefined;
    const customerName = invoice.customerExternalId
      ? (customerNames.get(invoiceKey(invoice.connectionId, invoice.customerExternalId)) ?? null)
      : null;
    const latest = latestByInvoice.get(invoice.id);

    const base: BillingReviewItem = {
      id: invoice.id,
      externalId: invoice.externalId,
      kind: invoice.kind,
      number: invoice.number ?? null,
      customerName,
      currency: invoice.currency ?? "",
      amount: decimalString(invoice.total ?? "0"),
      status: invoice.status ?? "",
      issuedAt: invoice.issuedAt ?? null,
      sourceUrl: invoice.sourceUrl ?? null,
      projectId: invoice.projectId ?? null,
      projectName: project?.name ?? null,
      projectArchived: project?.archived ?? false,
      suggestions: [],
      match: null,
    };

    if (invoice.projectId) {
      base.match = latest
        ? {
            decision: latest.decision,
            label: BILLING_MATCH_DECISION_LABELS[latest.decision],
            detail: describeMatchBasis(latest.basis),
            at: latest.createdAt,
          }
        : null;
      matched.push(base);
      continue;
    }

    base.suggestions = suggestProjects({
      invoice: {
        currency: invoice.currency ?? "",
        issuedAt: invoice.issuedAt ?? null,
        lineDescriptions: (invoice.lines ?? []).map((line) => line.description),
      },
      customerName,
      projects: matchingProjects,
      dismissedProjectIds: dismissalsByInvoice.get(invoice.id) ?? new Set<string>(),
    });
    toReview.push(base);
  }

  return { toReview, matched, truncated, limit: BILLING_REVIEW_LIMIT };
}
