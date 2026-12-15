import {
  currentMonthKey,
  monthRange,
  parseMonthKey,
  shiftMonthKey,
} from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth/guard";
import { reconcileInvoice, summarizePeriod } from "@/modules/ai-costs/invoice";
import { readReconciliationMonth } from "@/modules/ai-costs/invoice.repository";
import { hasCostDimension } from "@/modules/ai-costs/dimensions";
import { inboxEntryState } from "@/modules/ai-costs/inbox";
import { listInboxEntries } from "@/modules/ai-costs/repository";
import { isBankOwnerAllowed } from "@/modules/bank/domain";
import { hasModule, type ModuleKey } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import { viewerOf, visibleTo } from "@/modules/identity/scope";
import { MAPPING_SELECTOR_LABELS } from "@/modules/micro-business/mapping";
import { readMappingReviewQueue } from "@/modules/micro-business/mapping.repository";
import {
  detectDuplicateCandidates,
  detectIncompletePeriods,
  detectInvoiceVariance,
  detectMissingDimensions,
  detectStaleSources,
  type AiImportPeriodDto,
  type InvoiceMonthDto,
} from "./detectors";
import {
  AI_IMPORT_AUDIT_LIMIT,
  capFindings,
  DATA_QUALITY_CATEGORIES,
  detectorBlockReason,
  DUPLICATE_SCAN_LIMIT,
  DUPLICATE_WINDOW_MONTHS,
  sortFindings,
  VARIANCE_WINDOW_MONTHS,
  type DataQualityCategory,
  type DataQualityFinding,
  type DataQualitySection,
} from "./domain";

/**
 * Data-quality loaders (M18-04). Read-only, workspace-scoped, permission-gated per
 * domain. Each section catches its own read failure so one broken source never hides
 * the others; raw rows stay inside this module and only summaries leave it.
 */

export type DataQualityReport = {
  generatedAt: Date;
  sections: DataQualitySection[];
  totalFindings: number;
};

type LoadedFindings = {
  findings: DataQualityFinding[];
  truncated?: boolean;
  note?: string | null;
};

function canReadModule(
  user: SessionUser,
  permission: "read-developer" | "read-financial",
  moduleKey: ModuleKey,
): boolean {
  return (
    hasPermission(user.workspace, permission) &&
    hasModule(user.workspace, moduleKey)
  );
}

async function loadStaleSources(user: SessionUser, now: Date): Promise<LoadedFindings> {
  const prisma = getPrisma();
  const workspaceId = user.workspace.id;
  const loadIntegrations = canReadModule(user, "read-developer", "development");
  const loadBank =
    canReadModule(user, "read-financial", "budget") && isBankOwnerAllowed(user.workspace);
  const loadAi = canReadModule(user, "read-developer", "ai-costs");

  const [integrations, bankConnections, aiConnections] = await Promise.all([
    loadIntegrations
      ? prisma.integrationConnection.findMany({
          where: { workspaceId },
          orderBy: [{ provider: "asc" }, { id: "asc" }],
          select: {
            id: true,
            provider: true,
            instanceUrl: true,
            status: true,
            lastSyncedAt: true,
            lastSyncError: true,
          },
        })
      : Promise.resolve([]),
    loadBank
      ? prisma.bankConnection.findMany({
          where: { workspaceId },
          orderBy: [{ bankName: "asc" }, { id: "asc" }],
          select: {
            id: true,
            bankName: true,
            status: true,
            lastSyncedAt: true,
            lastSyncError: true,
          },
        })
      : Promise.resolve([]),
    loadAi
      ? prisma.aiProviderConnection.findMany({
          where: { workspaceId },
          orderBy: [{ provider: "asc" }, { instanceUrl: "asc" }, { id: "asc" }],
          select: {
            id: true,
            provider: true,
            accountLabel: true,
            status: true,
            lastValidationError: true,
          },
        })
      : Promise.resolve([]),
  ]);

  return {
    findings: detectStaleSources(
      {
        integrations: integrations.map((row) => ({
          ...row,
          provider: row.provider as "GITHUB" | "GITLAB",
          status: row.status as "NOT_CONNECTED" | "CONNECTED" | "ERROR",
        })),
        bankConnections,
        aiConnections,
      },
      now,
    ),
  };
}

async function loadMissingDimensions(user: SessionUser): Promise<LoadedFindings> {
  const prisma = getPrisma();
  const workspaceId = user.workspace.id;
  const loadInbox = canReadModule(user, "read-developer", "ai-costs");
  const loadMapping =
    hasPermission(user.workspace, "read-financial") &&
    hasModule(user.workspace, "micro-business") &&
    hasModule(user.workspace, "development");

  const [inbox, queue] = await Promise.all([
    loadInbox ? listInboxEntries(workspaceId) : Promise.resolve(null),
    loadMapping ? readMappingReviewQueue(workspaceId) : Promise.resolve(null),
  ]);

  const inboxEntries =
    inbox?.entries.map(({ entry, totals }) => ({
      id: entry.id,
      periodStart: entry.periodStart,
      periodEnd: entry.periodEnd,
      amount: entry.amount.amount.toFixed(2),
      currency: entry.amount.currency,
      state: inboxEntryState(totals),
      hasDimension: hasCostDimension(entry.dimensions),
    })) ?? [];

  const ambiguous = queue?.items.filter((item) => item.resolution.status === "ambiguous") ?? [];
  const candidateIds = [
    ...new Set(
      ambiguous.flatMap((item) =>
        item.resolution.status === "ambiguous"
          ? item.resolution.candidates.map((candidate) => candidate.projectId)
          : [],
      ),
    ),
  ];
  const projectNames =
    candidateIds.length > 0
      ? new Map(
          (
            await prisma.project.findMany({
              where: { workspaceId, id: { in: candidateIds } },
              select: { id: true, name: true },
            })
          ).map((project) => [project.id, project.name]),
        )
      : new Map<string, string>();

  const mappingItems =
    queue?.items.map((item) => ({
      kind: item.kind,
      repository: item.repository,
      number: item.number,
      status: item.resolution.status,
      selectorLabel:
        item.resolution.status === "ambiguous"
          ? MAPPING_SELECTOR_LABELS[item.resolution.selector]
          : null,
      candidateProjectNames:
        item.resolution.status === "ambiguous"
          ? item.resolution.candidates.map(
              (candidate) => projectNames.get(candidate.projectId) ?? candidate.projectId,
            )
          : [],
    })) ?? [];

  return {
    findings: detectMissingDimensions({ inboxEntries, mappingItems }),
    truncated: (inbox?.truncated ?? false) || (queue?.truncated ?? false),
  };
}

async function loadDuplicateCandidates(
  user: SessionUser,
  now: Date,
): Promise<LoadedFindings> {
  const viewer = viewerOf(user);
  const from = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth() - (DUPLICATE_WINDOW_MONTHS - 1),
      1,
    ),
  );

  const rows = await getPrisma().transaction.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      AND: [visibleTo(viewer), { account: visibleTo(viewer) }],
      operationDate: { gte: from },
    },
    orderBy: [{ operationDate: "desc" }, { id: "desc" }],
    take: DUPLICATE_SCAN_LIMIT + 1,
    select: {
      id: true,
      accountId: true,
      operationDate: true,
      label: true,
      amount: true,
      currency: true,
      account: { select: { name: true } },
    },
  });

  const truncated = rows.length > DUPLICATE_SCAN_LIMIT;
  const findings = detectDuplicateCandidates(
    rows.slice(0, DUPLICATE_SCAN_LIMIT).map((row) => ({
      id: row.id,
      accountId: row.accountId,
      accountName: row.account.name,
      operationDate: row.operationDate,
      label: row.label,
      amount: row.amount.toFixed(2),
      currency: row.currency,
    })),
  );

  return { findings, truncated };
}

async function loadInvoiceVariance(user: SessionUser, now: Date): Promise<LoadedFindings> {
  const workspaceId = user.workspace.id;
  const current = currentMonthKey(now);
  const monthKeys = Array.from({ length: VARIANCE_WINDOW_MONTHS }, (_, index) =>
    shiftMonthKey(current, -(VARIANCE_WINDOW_MONTHS - 1 - index)),
  );

  const months: InvoiceMonthDto[] = await Promise.all(
    monthKeys.map(async (monthKey) => {
      const { year, month } = parseMonthKey(monthKey);
      const range = monthRange(year, month);
      const data = await readReconciliationMonth(workspaceId, range.start, range.end);
      const providers = summarizePeriod({
        estimated: data.estimated,
        reported: data.reported,
        invoiceCounts: data.invoices.reduce(
          (counts, { invoice }) =>
            counts.set(invoice.provider, (counts.get(invoice.provider) ?? 0) + 1),
          new Map<string, number>(),
        ),
      });
      const invoices = data.invoices.map(({ invoice, reported }) => {
        const result = reconcileInvoice(invoice, reported);
        return {
          id: invoice.id,
          provider: invoice.provider,
          number: invoice.number,
          status: result.status,
          usageVariance: result.usageVariance,
          currency: invoice.currency,
        };
      });

      return {
        monthKey,
        providers: providers.map((row) => ({
          provider: row.provider,
          state: row.state,
          reportedAmounts: row.reported,
          estimatedAmounts: row.estimated,
          invoiceCount: row.invoiceCount,
        })),
        invoices,
      };
    }),
  );

  const nonEmpty = months.filter(
    (month) => month.providers.length > 0 || month.invoices.length > 0,
  );

  return {
    findings: detectInvoiceVariance(nonEmpty),
    note:
      nonEmpty.length === 0
        ? `Aucune facture ni coût fournisseur sur les ${VARIANCE_WINDOW_MONTHS} derniers mois.`
        : null,
  };
}

function stringOrNull(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 && value.length <= 64
    ? value
    : null;
}

async function loadIncompletePeriods(user: SessionUser, now: Date): Promise<LoadedFindings> {
  const prisma = getPrisma();
  const workspaceId = user.workspace.id;
  const loadIntegrations = canReadModule(user, "read-developer", "development");
  const loadBank =
    canReadModule(user, "read-financial", "budget") && isBankOwnerAllowed(user.workspace);
  const loadAi = canReadModule(user, "read-developer", "ai-costs");

  const [connections, bankConnections, auditEvents] = await Promise.all([
    loadIntegrations
      ? prisma.integrationConnection.findMany({
          where: { workspaceId },
          orderBy: [{ provider: "asc" }, { id: "asc" }],
          select: {
            id: true,
            provider: true,
            instanceUrl: true,
            syncRuns: {
              orderBy: [{ startedAt: "desc" }, { id: "desc" }],
              take: 1,
              select: {
                id: true,
                status: true,
                startedAt: true,
                failed: true,
                errorSummary: true,
              },
            },
          },
        })
      : Promise.resolve([]),
    loadBank
      ? prisma.bankConnection.findMany({
          where: { workspaceId },
          orderBy: [{ bankName: "asc" }, { id: "asc" }],
          select: {
            id: true,
            bankName: true,
            status: true,
            lastSyncError: true,
            lastRunCounters: true,
          },
        })
      : Promise.resolve([]),
    loadAi
      ? prisma.auditEvent.findMany({
          where: { workspaceId, action: "integration.sync" },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: AI_IMPORT_AUDIT_LIMIT,
          select: { id: true, entityId: true, outcome: true, metadata: true },
        })
      : Promise.resolve([]),
  ]);

  const syncRuns = connections.flatMap((connection) =>
    connection.syncRuns.map((run) => ({
      id: run.id,
      connectionId: connection.id,
      provider: connection.provider as "GITHUB" | "GITLAB",
      instanceUrl: connection.instanceUrl,
      status: run.status as "RUNNING" | "SUCCESS" | "PARTIAL" | "FAILED",
      startedAt: run.startedAt,
      failed: run.failed,
      errorSummary: run.errorSummary,
    })),
  );

  const bankPeriods = bankConnections.map((connection) => {
    const counters =
      connection.lastRunCounters &&
      typeof connection.lastRunCounters === "object" &&
      !Array.isArray(connection.lastRunCounters)
        ? (connection.lastRunCounters as Record<string, unknown>)
        : {};
    const lastRunFailed =
      typeof counters.failed === "number" &&
      Number.isFinite(counters.failed) &&
      counters.failed > 0
        ? counters.failed
        : 0;

    return {
      id: connection.id,
      bankName: connection.bankName,
      status: connection.status,
      lastSyncError: connection.lastSyncError,
      lastRunFailed,
      duplicateScanTruncated: counters.duplicateScanTruncated === true,
    };
  });

  const seenImports = new Set<string>();
  const aiImports: AiImportPeriodDto[] = [];
  for (const event of auditEvents) {
    if (
      !event.metadata ||
      typeof event.metadata !== "object" ||
      Array.isArray(event.metadata)
    ) {
      continue;
    }
    const metadata = event.metadata as Record<string, unknown>;
    const kind = metadata.kind;
    const provider = metadata.provider;
    if (
      (kind !== "ai_costs" && kind !== "ai_usage") ||
      typeof provider !== "string" ||
      provider.length === 0
    ) {
      continue;
    }
    const key = `${event.entityId ?? ""}:${kind}:${provider}`;
    if (seenImports.has(key)) continue;
    seenImports.add(key);
    aiImports.push({
      id: event.id,
      provider,
      kind,
      failed: event.outcome !== "SUCCESS",
      error: stringOrNull(metadata, "error"),
      reconciliation: stringOrNull(metadata, "reconciliation"),
      stoppedBy: stringOrNull(metadata, "stoppedBy"),
      usageStoppedBy: stringOrNull(metadata, "usageStoppedBy"),
      seats: stringOrNull(metadata, "seats"),
    });
  }

  return {
    findings: detectIncompletePeriods(
      { syncRuns, bankConnections: bankPeriods, aiImports },
      now,
    ),
    truncated: loadAi && auditEvents.length >= AI_IMPORT_AUDIT_LIMIT,
    note:
      loadAi && auditEvents.length >= AI_IMPORT_AUDIT_LIMIT
        ? `Seuls les ${AI_IMPORT_AUDIT_LIMIT} derniers imports sont relus.`
        : null,
  };
}

async function loadCategory(
  category: DataQualityCategory,
  user: SessionUser,
  now: Date,
): Promise<LoadedFindings> {
  switch (category) {
    case "stale_sources":
      return loadStaleSources(user, now);
    case "missing_dimensions":
      return loadMissingDimensions(user);
    case "duplicate_candidates":
      return loadDuplicateCandidates(user, now);
    case "invoice_variance":
      return loadInvoiceVariance(user, now);
    case "incomplete_periods":
      return loadIncompletePeriods(user, now);
  }
}

async function sectionFor(
  category: DataQualityCategory,
  user: SessionUser,
  now: Date,
): Promise<DataQualitySection> {
  const block = detectorBlockReason(
    category,
    user.workspace,
    user.workspace.modules,
    isBankOwnerAllowed(user.workspace),
  );
  if (block) {
    return {
      category,
      state: block,
      findings: [],
      truncated: false,
      note:
        block === "forbidden"
          ? "Permission insuffisante pour lire cette famille de données."
          : "Module requis inactif : détection non exécutée.",
    };
  }

  try {
    const loaded = await loadCategory(category, user, now);
    const capped = capFindings(sortFindings(loaded.findings));
    return {
      category,
      state: "ok",
      findings: capped.findings,
      truncated: (loaded.truncated ?? false) || capped.truncated,
      note: loaded.note ?? null,
    };
  } catch (error) {
    // Name only: a database error message can quote rows or identifiers.
    console.error(
      `[data-quality:${category}] ${error instanceof Error ? error.name : typeof error}`,
    );
    return {
      category,
      state: "error",
      findings: [],
      truncated: false,
      note: "Lecture impossible pour le moment : ce n'est pas une absence de problème.",
    };
  }
}

/** Runs every permitted detector, workspace-scoped for the signed-in member. */
export async function readDataQualityReport(
  user: SessionUser,
  now: Date = new Date(),
): Promise<DataQualityReport> {
  const sections = await Promise.all(
    DATA_QUALITY_CATEGORIES.map((category) => sectionFor(category, user, now)),
  );

  return {
    generatedAt: now,
    sections,
    totalFindings: sections.reduce((sum, section) => sum + section.findings.length, 0),
  };
}

