import type { SessionUser } from "@/lib/auth/guard";
import { toDateOnlyString } from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import { hasModule, type ModuleKey } from "@/modules/catalog/catalog";
import { hasPermission, type Permission } from "@/modules/identity/permissions";

/**
 * Normalized JSON workspace archive (M18-05).
 *
 * One bounded, authenticated export of the normalized records: costs, allocations,
 * projects, revenue documents and movements, agents (versions and run metadata) and
 * budget recommendation decisions. Every collection is capped at
 * `ARCHIVE_COLLECTION_LIMIT` rows and its name is listed in `truncated` when the cap
 * cut it. Collections are omitted with a reason when the member lacks the domain read
 * permission or the module is inactive — never silently empty.
 *
 * Captured prompts/completions (`AgentRunContent`), credentials, tokens and ciphertexts
 * are deliberately absent from the archive.
 */

export const ARCHIVE_COLLECTION_LIMIT = 5_000;
export const ARCHIVE_FORMAT_VERSION = 1;

export type ArchiveSummary = {
  formatVersion: number;
  generatedAt: string;
  workspace: { id: string; name: string; kind: string };
  collections: Record<string, unknown[]>;
  omitted: { collection: string; reason: "permission" | "module_inactive" }[];
  truncated: string[];
};

export type WorkspaceArchiveResult = {
  archive: ArchiveSummary;
  fileName: string;
  totalRows: number;
  includedSections: number;
};

function day(value: Date | null): string | null {
  return value ? toDateOnlyString(value) : null;
}

function instant(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function money(value: { toFixed(digits: number): string } | null): string | null {
  return value ? value.toFixed(2) : null;
}

function exact(value: { toString(): string } | null): string | null {
  return value ? value.toString() : null;
}

function blockReason(
  user: SessionUser,
  permission: Permission,
  moduleKey: ModuleKey,
): "permission" | "module_inactive" | null {
  if (!hasPermission(user.workspace, permission)) return "permission";
  if (!hasModule(user.workspace, moduleKey)) return "module_inactive";
  return null;
}

function bound<T>(
  name: string,
  rows: T[],
  truncated: string[],
): T[] {
  if (rows.length > ARCHIVE_COLLECTION_LIMIT) {
    truncated.push(name);
    return rows.slice(0, ARCHIVE_COLLECTION_LIMIT);
  }
  return rows;
}

export async function buildWorkspaceArchive(
  user: SessionUser,
  now: Date = new Date(),
): Promise<WorkspaceArchiveResult> {
  const prisma = getPrisma();
  const workspaceId = user.workspace.id;
  const collections: Record<string, unknown[]> = {};
  const omitted: ArchiveSummary["omitted"] = [];
  const truncated: string[] = [];

  const omit = (names: string[], reason: "permission" | "module_inactive") => {
    for (const collection of names) omitted.push({ collection, reason });
  };

  const costBlock = blockReason(user, "read-developer", "ai-costs");
  if (costBlock) {
    omit(["costs", "allocations"], costBlock);
  } else {
    const [costs, allocations] = await Promise.all([
      prisma.costEntry.findMany({
        where: { workspaceId },
        orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, periodStart: true, periodEnd: true, amount: true, currency: true,
          actuality: true, status: true, sourceKind: true, sourceProvider: true,
          sourceExternalId: true, sourceImportId: true, sourceRowNumber: true,
          sourceEnteredBy: true, sourceCapturedAt: true, notes: true,
          projectId: true, clientId: true, repository: true, developerId: true,
          agentId: true, issueId: true, pullRequestId: true, environment: true,
          tags: true, finalizedAt: true, createdAt: true, updatedAt: true,
        },
      }),
      prisma.costAllocation.findMany({
        where: { entry: { workspaceId } },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, entryId: true, amount: true, projectId: true, clientId: true,
          repository: true, developerId: true, agentId: true, issueId: true,
          pullRequestId: true, environment: true, tags: true, policyVersionId: true,
          policyMeasure: true, createdAt: true, updatedAt: true,
          entry: { select: { currency: true } },
        },
      }),
    ]);
    collections.costs = bound("costs", costs, truncated).map((row) => ({
      id: row.id,
      periodStart: day(row.periodStart),
      periodEnd: day(row.periodEnd),
      amount: money(row.amount),
      currency: row.currency,
      actuality: row.actuality,
      status: row.status,
      sourceKind: row.sourceKind,
      source: {
        provider: row.sourceProvider,
        externalId: row.sourceExternalId,
        importId: row.sourceImportId,
        rowNumber: row.sourceRowNumber,
        enteredBy: row.sourceEnteredBy,
        capturedAt: instant(row.sourceCapturedAt),
      },
      notes: row.notes,
      dimensions: {
        projectId: row.projectId,
        clientId: row.clientId,
        repository: row.repository,
        developerId: row.developerId,
        agentId: row.agentId,
        issueId: row.issueId,
        pullRequestId: row.pullRequestId,
        environment: row.environment,
        tags: row.tags,
      },
      finalizedAt: instant(row.finalizedAt),
      createdAt: instant(row.createdAt),
      updatedAt: instant(row.updatedAt),
    }));
    collections.allocations = bound("allocations", allocations, truncated).map((row) => ({
      id: row.id,
      entryId: row.entryId,
      amount: money(row.amount),
      currency: row.entry.currency,
      dimensions: {
        projectId: row.projectId,
        clientId: row.clientId,
        repository: row.repository,
        developerId: row.developerId,
        agentId: row.agentId,
        issueId: row.issueId,
        pullRequestId: row.pullRequestId,
        environment: row.environment,
        tags: row.tags,
      },
      policyVersionId: row.policyVersionId,
      policyMeasure: exact(row.policyMeasure),
      createdAt: instant(row.createdAt),
      updatedAt: instant(row.updatedAt),
    }));
  }

  const businessBlock = blockReason(user, "read-financial", "micro-business");
  if (businessBlock) {
    omit(
      ["projects", "revenueDocuments", "revenuePayments", "revenueRefunds", "revenueWriteOffs"],
      businessBlock,
    );
  } else {
    const [projects, documents, payments, refunds, writeOffs] = await Promise.all([
      prisma.project.findMany({
        where: { workspaceId },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, clientId: true, name: true, billingModel: true, status: true,
          currency: true, startDate: true, endDate: true, notes: true,
          archivedAt: true, createdAt: true, updatedAt: true,
        },
      }),
      prisma.revenueDocument.findMany({
        where: { workspaceId },
        orderBy: [{ issuedOn: "desc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, projectId: true, clientId: true, creditNoteForId: true, kind: true,
          currency: true, amount: true, issuedOn: true, dueOn: true, recognizedOn: true,
          recognizedAmount: true, notes: true, createdAt: true, updatedAt: true,
        },
      }),
      prisma.revenuePayment.findMany({
        where: { workspaceId },
        orderBy: [{ paidOn: "desc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, documentId: true, amount: true, paidOn: true, notes: true, createdAt: true,
          document: { select: { currency: true } },
        },
      }),
      prisma.revenueRefund.findMany({
        where: { workspaceId },
        orderBy: [{ refundedOn: "desc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, documentId: true, amount: true, refundedOn: true, notes: true, createdAt: true,
          document: { select: { currency: true } },
        },
      }),
      prisma.revenueWriteOff.findMany({
        where: { workspaceId },
        orderBy: [{ writtenOffOn: "desc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, documentId: true, amount: true, writtenOffOn: true, notes: true, createdAt: true,
          document: { select: { currency: true } },
        },
      }),
    ]);
    collections.projects = bound("projects", projects, truncated).map((row) => ({
      id: row.id, clientId: row.clientId, name: row.name, billingModel: row.billingModel,
      status: row.status, currency: row.currency, startDate: day(row.startDate),
      endDate: day(row.endDate), notes: row.notes, archivedAt: instant(row.archivedAt),
      createdAt: instant(row.createdAt), updatedAt: instant(row.updatedAt),
    }));
    collections.revenueDocuments = bound("revenueDocuments", documents, truncated).map((row) => ({
      id: row.id, projectId: row.projectId, clientId: row.clientId,
      creditNoteForId: row.creditNoteForId, kind: row.kind, currency: row.currency,
      amount: money(row.amount), issuedOn: day(row.issuedOn), dueOn: day(row.dueOn),
      recognizedOn: day(row.recognizedOn), recognizedAmount: money(row.recognizedAmount),
      notes: row.notes, createdAt: instant(row.createdAt), updatedAt: instant(row.updatedAt),
    }));
    collections.revenuePayments = bound("revenuePayments", payments, truncated).map((row) => ({
      id: row.id, documentId: row.documentId, amount: money(row.amount),
      currency: row.document.currency, paidOn: day(row.paidOn), notes: row.notes,
      createdAt: instant(row.createdAt),
    }));
    collections.revenueRefunds = bound("revenueRefunds", refunds, truncated).map((row) => ({
      id: row.id, documentId: row.documentId, amount: money(row.amount),
      currency: row.document.currency, refundedOn: day(row.refundedOn), notes: row.notes,
      createdAt: instant(row.createdAt),
    }));
    collections.revenueWriteOffs = bound("revenueWriteOffs", writeOffs, truncated).map((row) => ({
      id: row.id, documentId: row.documentId, amount: money(row.amount),
      currency: row.document.currency, writtenOffOn: day(row.writtenOffOn), notes: row.notes,
      createdAt: instant(row.createdAt),
    }));
  }

  const agentBlock = blockReason(user, "read-developer", "agents");
  if (agentBlock) {
    omit(["agents", "agentVersions", "agentRuns"], agentBlock);
  } else {
    const [agents, versions, runs] = await Promise.all([
      prisma.agent.findMany({
        where: { workspaceId },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: { id: true, name: true, status: true, createdAt: true, updatedAt: true },
      }),
      prisma.agentVersion.findMany({
        where: { agent: { workspaceId } },
        orderBy: [{ agentId: "asc" }, { version: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, agentId: true, version: true, modelPolicy: true, tools: true,
          ownerId: true, repositoryScopes: true, fingerprint: true, createdAt: true,
        },
      }),
      prisma.agentRun.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: ARCHIVE_COLLECTION_LIMIT + 1,
        select: {
          id: true, agentVersionId: true, externalRef: true, traceId: true, startedAt: true,
          endedAt: true, inputTokens: true, outputTokens: true, retries: true, toolCalls: true,
          result: true, initiator: true, deliveryLinks: true, taskType: true, outcome: true,
          classificationSource: true, createdAt: true, updatedAt: true,
        },
      }),
    ]);
    collections.agents = bound("agents", agents, truncated).map((row) => ({
      id: row.id, name: row.name, status: row.status,
      createdAt: instant(row.createdAt), updatedAt: instant(row.updatedAt),
    }));
    collections.agentVersions = bound("agentVersions", versions, truncated).map((row) => ({
      id: row.id, agentId: row.agentId, version: row.version, modelPolicy: row.modelPolicy,
      tools: row.tools, ownerId: row.ownerId, repositoryScopes: row.repositoryScopes,
      fingerprint: row.fingerprint, createdAt: instant(row.createdAt),
    }));
    collections.agentRuns = bound("agentRuns", runs, truncated).map((row) => ({
      id: row.id, agentVersionId: row.agentVersionId, externalRef: row.externalRef,
      traceId: row.traceId, startedAt: instant(row.startedAt), endedAt: instant(row.endedAt),
      inputTokens: row.inputTokens, outputTokens: row.outputTokens, retries: row.retries,
      toolCalls: row.toolCalls, result: row.result, initiator: row.initiator,
      deliveryLinks: row.deliveryLinks, taskType: row.taskType, outcome: row.outcome,
      classificationSource: row.classificationSource, createdAt: instant(row.createdAt),
      updatedAt: instant(row.updatedAt),
    }));
  }

  const recommendationBlock = blockReason(user, "read-financial", "budget");
  if (recommendationBlock) {
    omit(["recommendations"], recommendationBlock);
  } else {
    const rows = await prisma.budgetRecommendation.findMany({
      where: { workspaceId },
      orderBy: [{ decidedAt: "desc" }, { id: "asc" }],
      take: ARCHIVE_COLLECTION_LIMIT + 1,
      select: {
        id: true, userId: true, categoryId: true, currency: true, targetYear: true,
        targetMonth: true, formulaVersion: true, proposedAmount: true, previousAmount: true,
        status: true, evidence: true, budgetId: true, createdAt: true, decidedAt: true,
      },
    });
    collections.recommendations = bound("recommendations", rows, truncated).map((row) => ({
      id: row.id, userId: row.userId, categoryId: row.categoryId, currency: row.currency,
      targetYear: row.targetYear, targetMonth: row.targetMonth,
      formulaVersion: row.formulaVersion, proposedAmount: money(row.proposedAmount),
      previousAmount: money(row.previousAmount), status: row.status,
      evidence: row.evidence, budgetId: row.budgetId,
      createdAt: instant(row.createdAt), decidedAt: instant(row.decidedAt),
    }));
  }

  const totalRows = Object.values(collections).reduce((sum, rows) => sum + rows.length, 0);
  const archive: ArchiveSummary = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    generatedAt: now.toISOString(),
    workspace: {
      id: user.workspace.id,
      name: user.workspace.name,
      kind: user.workspace.kind,
    },
    collections,
    omitted,
    truncated,
  };

  return {
    archive,
    fileName: `export-normalise-${toDateOnlyString(now)}.json`,
    totalRows,
    includedSections: Object.keys(collections).length,
  };
}
