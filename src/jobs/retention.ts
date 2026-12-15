import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { recordAuditEvent } from "@/modules/audit/repository";
import { pruneDeliveryHistory, pruneSyncRuns } from "@/modules/integrations/repository";
import { pruneAgentRunContent } from "@/modules/privacy/repository";
import {
  AUDIT_RETENTION_DAYS,
  DELIVERY_RETENTION_DAYS,
  effectiveRetentionDays,
  RETENTION_POLICY_KEYS,
  SYNC_RUN_RETENTION_DAYS,
  type RetentionPolicyKey,
} from "@/modules/retention/domain";
import {
  pruneAgentRuns,
  pruneAggregates,
  pruneCosts,
  pruneFinancialRecords,
} from "@/modules/retention/repository";

export {
  AGENT_RUN_RETENTION_DAYS,
  AGGREGATE_RETENTION_DAYS,
  AUDIT_RETENTION_DAYS,
  COST_RETENTION_DAYS,
  DELIVERY_RETENTION_DAYS,
  MAX_CUSTOM_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS,
  RETENTION_POLICIES,
  RETENTION_POLICY_KEYS,
  SYNC_RUN_RETENTION_DAYS,
} from "@/modules/retention/domain";

/**
 * Retention job (M18-06).
 *
 * Each data class has its own window, resolved per workspace from
 * `RetentionPolicy` overrides or the code defaults in `modules/retention/domain.ts`.
 * The job runs deliberately — by the operator or an external scheduler — never from a
 * loop in the web process. Every purge is workspace-scoped, bounded by its cutoff,
 * idempotent and safe to re-run.
 *
 * Dry-run counts what would be deleted without deleting anything or writing an audit
 * entry. A real run writes one `retention.purge` audit entry per workspace with the
 * per-class counts. Financial records are purged only when the owner set a window AND
 * `includeFinancial` is true (`--include-financial` on the CLI).
 */

export function retentionCutoff(
  now: Date,
  retentionDays: number = SYNC_RUN_RETENTION_DAYS,
): Date {
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
}

export type RetentionCounts = Record<RetentionPolicyKey, number>;

export const EMPTY_RETENTION_COUNTS: RetentionCounts = {
  sync_runs: 0,
  delivery_history: 0,
  agent_runs: 0,
  prompts: 0,
  costs: 0,
  financial_records: 0,
  audit_events: 0,
  aggregates: 0,
};

function emptyCounts(): RetentionCounts {
  return { ...EMPTY_RETENTION_COUNTS };
}

async function pruneAuditEventsForWorkspace(
  workspaceId: string,
  olderThan: Date,
  dryRun: boolean,
  client?: Prisma.TransactionClient,
): Promise<number> {
  const prisma = client ?? getPrisma();
  const where = { workspaceId, createdAt: { lt: olderThan } };

  if (dryRun) {
    return prisma.auditEvent.count({ where });
  }

  const deleted = await prisma.auditEvent.deleteMany({ where });
  return deleted.count;
}

async function pruneClass(
  key: RetentionPolicyKey,
  workspaceId: string,
  olderThan: Date,
  dryRun: boolean,
  client?: Prisma.TransactionClient,
): Promise<number> {
  const input = { workspaceId, olderThan, dryRun };
  const run = (
    fn: (
      value: { workspaceId: string; olderThan: Date; dryRun: boolean },
      tx?: Prisma.TransactionClient,
    ) => Promise<number>,
  ) => (client ? fn(input, client) : fn(input));

  switch (key) {
    case "sync_runs":
      return run(pruneSyncRuns);
    case "delivery_history":
      return run(pruneDeliveryHistory);
    case "agent_runs":
      return run(pruneAgentRuns);
    case "prompts":
      return run(pruneAgentRunContent);
    case "costs":
      return run(pruneCosts);
    case "financial_records":
      return run(pruneFinancialRecords);
    case "audit_events":
      return pruneAuditEventsForWorkspace(workspaceId, olderThan, dryRun, client);
    case "aggregates":
      return run(pruneAggregates);
  }
}

export type WorkspaceRetentionResult = {
  workspaceId: string;
  deleted: RetentionCounts;
  total: number;
};

export type RetentionRunSummary = {
  dryRun: boolean;
  includeFinancial: boolean;
  workspaces: WorkspaceRetentionResult[];
  totals: RetentionCounts;
  totalDeleted: number;
  /** Workspaces whose financial policy is set but skipped because the flag was absent. */
  financialSkippedWorkspaces: number;
};

/** Runs every configured retention policy, workspace by workspace. */
export async function runRetention(
  options: { now?: Date; dryRun?: boolean; includeFinancial?: boolean } = {},
): Promise<RetentionRunSummary> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const includeFinancial = options.includeFinancial === true;
  const prisma = getPrisma();

  const workspaces = await prisma.workspace.findMany({
    select: {
      id: true,
      retentionPolicies: { select: { dataClass: true, retentionDays: true } },
    },
  });

  const totals = emptyCounts();
  const results: WorkspaceRetentionResult[] = [];
  let financialSkippedWorkspaces = 0;
  let totalDeleted = 0;

  for (const workspace of workspaces) {
    const overrides = new Map<string, number | null>(
      (workspace.retentionPolicies ?? []).map((row) => [row.dataClass, row.retentionDays]),
    );
    const deleted = emptyCounts();

    const pruneWorkspace = async (client?: Prisma.TransactionClient): Promise<number> => {
      for (const key of RETENTION_POLICY_KEYS) {
        const days = effectiveRetentionDays(key, overrides);
        if (days === null) continue;

        if (key === "financial_records" && !includeFinancial) {
          financialSkippedWorkspaces += 1;
          continue;
        }

        deleted[key] = await pruneClass(
          key,
          workspace.id,
          retentionCutoff(now, days),
          dryRun,
          client,
        );
      }

      const total = RETENTION_POLICY_KEYS.reduce((sum, key) => sum + deleted[key], 0);
      if (!dryRun && total > 0) {
        // Same transaction as the deletions: a purge cannot commit without its entry.
        await recordAuditEvent(
          {
            workspaceId: workspace.id,
            actorId: null,
            action: "retention.purge",
            entityType: "RETENTION",
            outcome: "SUCCESS",
            metadata: { ...deleted },
          },
          { client },
        );
      }
      return total;
    };

    const total = dryRun
      ? await pruneWorkspace()
      : await prisma.$transaction((tx) => pruneWorkspace(tx));

    results.push({ workspaceId: workspace.id, deleted, total });
    for (const key of RETENTION_POLICY_KEYS) {
      totals[key] += deleted[key];
    }
    totalDeleted += total;
  }

  return {
    dryRun,
    includeFinancial,
    workspaces: results,
    totals,
    totalDeleted,
    financialSkippedWorkspaces,
  };
}

/* -------------------------------------------------------------------------- */
/* Per-class cleanup helpers kept for callers and existing tests.              */
/* -------------------------------------------------------------------------- */

/** Synchronisation history: 90 days by default, keeping each connection's latest success. */
export async function cleanUpSyncRuns(
  options: { now?: Date; retentionDays?: number } = {},
): Promise<{ workspaces: number; deleted: number }> {
  const now = options.now ?? new Date();
  const olderThan = retentionCutoff(now, options.retentionDays);

  const workspaces = await getPrisma().workspace.findMany({ select: { id: true } });

  let deleted = 0;
  for (const workspace of workspaces) {
    deleted += await pruneSyncRuns({ workspaceId: workspace.id, olderThan });
  }

  return { workspaces: workspaces.length, deleted };
}

/**
 * Deletes audit entries older than the retention window, workspace by workspace.
 *
 * This is the only deletion path for `AuditEvent`: the module has no update and no
 * delete, and no page or Server Action can reach this function. The workspace filter
 * keeps the cleanup owner-scoped, and the cutoff is applied to `createdAt` only.
 */
export async function cleanUpAuditEvents(
  options: { now?: Date; retentionDays?: number } = {},
): Promise<{ workspaces: number; deleted: number }> {
  const now = options.now ?? new Date();
  const olderThan = retentionCutoff(now, options.retentionDays ?? AUDIT_RETENTION_DAYS);
  const workspaces = await getPrisma().workspace.findMany({ select: { id: true } });

  let deleted = 0;
  for (const workspace of workspaces) {
    deleted += await pruneAuditEventsForWorkspace(workspace.id, olderThan, false);
  }

  return { workspaces: workspaces.length, deleted };
}

/** Delivery history (M14-02): 13 months by default. */
export async function cleanUpDeliveryHistory(
  options: { now?: Date; retentionDays?: number } = {},
): Promise<{ workspaces: number; deleted: number }> {
  const now = options.now ?? new Date();
  const olderThan = retentionCutoff(now, options.retentionDays ?? DELIVERY_RETENTION_DAYS);
  const workspaces = await getPrisma().workspace.findMany({ select: { id: true } });

  let deleted = 0;
  for (const workspace of workspaces) {
    deleted += await pruneDeliveryHistory({ workspaceId: workspace.id, olderThan });
  }

  return { workspaces: workspaces.length, deleted };
}
