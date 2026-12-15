import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import {
  isRetentionPolicyKey,
  retentionDaysError,
  type RetentionPolicyKey,
} from "./domain";

/**
 * Retention policy storage and purge helpers (M18-06).
 *
 * Only the workspace owner changes a policy; the actor's membership is re-read in the
 * transaction. Every purge helper is workspace-scoped, bounded by a cutoff and
 * idempotent; `dryRun` counts what would be deleted without deleting anything.
 */

export type RetentionOverrideRecord = {
  dataClass: string;
  retentionDays: number | null;
};

/** Stored overrides of one workspace; an absent class uses the code default. */
export async function listRetentionOverrides(workspaceId: string): Promise<RetentionOverrideRecord[]> {
  return getPrisma().retentionPolicy.findMany({
    where: { workspaceId },
    orderBy: { dataClass: "asc" },
    select: { dataClass: true, retentionDays: true },
  });
}

export type RetentionPolicyChangeResult = "ok" | "forbidden" | "invalid";

/**
 * Sets a custom window (`days` number), disables purging (`null`) or resets the class
 * to its default (`undefined`) — owner only.
 */
export async function setRetentionPolicy(input: {
  workspaceId: string;
  actorId: string;
  dataClass: RetentionPolicyKey;
  retentionDays: number | null | undefined;
}): Promise<RetentionPolicyChangeResult> {
  return getPrisma().$transaction(async (tx) => {
    const actor = await tx.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: input.workspaceId, userId: input.actorId } },
      select: { role: true },
    });

    if (!actor || actor.role !== "OWNER") {
      return "forbidden" as const;
    }

    if (!isRetentionPolicyKey(input.dataClass)) {
      return "invalid" as const;
    }

    if (input.retentionDays === undefined) {
      await tx.retentionPolicy.deleteMany({
        where: { workspaceId: input.workspaceId, dataClass: input.dataClass },
      });
      return "ok" as const;
    }

    if (input.retentionDays !== null && retentionDaysError(input.dataClass, input.retentionDays)) {
      return "invalid" as const;
    }

    await tx.retentionPolicy.upsert({
      where: {
        workspaceId_dataClass: {
          workspaceId: input.workspaceId,
          dataClass: input.dataClass,
        },
      },
      create: {
        workspaceId: input.workspaceId,
        dataClass: input.dataClass,
        retentionDays: input.retentionDays,
      },
      update: { retentionDays: input.retentionDays },
    });

    return "ok" as const;
  });
}

/** Raw telemetry: agent runs (and their cascading links/content) older than the cutoff. */
export async function pruneAgentRuns(
  input: {
    workspaceId: string;
    olderThan: Date;
    dryRun?: boolean;
  },
  client?: Prisma.TransactionClient,
): Promise<number> {
  const prisma = client ?? getPrisma();
  const where = { workspaceId: input.workspaceId, createdAt: { lt: input.olderThan } };

  return input.dryRun
    ? prisma.agentRun.count({ where })
    : (await prisma.agentRun.deleteMany({ where })).count;
}

/** Costs: cost ledger entries and AI cost/usage lines whose period ended before the cutoff. */
export async function pruneCosts(
  input: {
    workspaceId: string;
    olderThan: Date;
    dryRun?: boolean;
  },
  client?: Prisma.TransactionClient,
): Promise<number> {
  const prisma = client ?? getPrisma();
  const workspaceId = input.workspaceId;
  const cutoff = { lt: input.olderThan };
  const where = { workspaceId, periodEnd: cutoff };

  if (input.dryRun) {
    const [entries, costLines, usageLines] = await Promise.all([
      prisma.costEntry.count({ where }),
      prisma.aiCostLine.count({ where }),
      prisma.aiUsageLine.count({ where }),
    ]);
    return entries + costLines + usageLines;
  }

  const [entries, costLines, usageLines] = await Promise.all([
    prisma.costEntry.deleteMany({ where }),
    prisma.aiCostLine.deleteMany({ where }),
    prisma.aiUsageLine.deleteMany({ where }),
  ]);
  return entries.count + costLines.count + usageLines.count;
}

/**
 * Financial records: transactions whose operation date precedes the cutoff and budgets
 * whose month precedes the cutoff month. Other financial/commercial tables (accounts,
 * properties, loans, quotes, invoices) stay out of automatic purge on purpose.
 *
 * Transactions linked to a property cashflow are kept: the relation is `SetNull`, so
 * deleting one would leave a cashflow with neither a transaction nor an amount — the
 * state `resolveCashflowAmount` refuses and which breaks the property totals.
 *
 * A purged bank import leaves the same `BankIgnoredTransaction` tombstone as a manual
 * deletion so the next sync never re-imports it; purge and tombstones share one
 * transaction. Counts cover deleted transactions and budgets only.
 */
export async function pruneFinancialRecords(
  input: {
    workspaceId: string;
    olderThan: Date;
    dryRun?: boolean;
  },
  client?: Prisma.TransactionClient,
): Promise<number> {
  const workspaceId = input.workspaceId;
  const transactionWhere = {
    workspaceId,
    operationDate: { lt: input.olderThan },
    cashflows: { none: {} },
  };
  const year = input.olderThan.getUTCFullYear();
  const month = input.olderThan.getUTCMonth() + 1;
  const budgetWhere = {
    workspaceId,
    OR: [{ year: { lt: year } }, { year, month: { lt: month } }],
  };

  if (input.dryRun) {
    const prisma = client ?? getPrisma();
    const [transactions, budgets] = await Promise.all([
      prisma.transaction.count({ where: transactionWhere }),
      prisma.budget.count({ where: budgetWhere }),
    ]);
    return transactions + budgets;
  }

  const purge = async (tx: Prisma.TransactionClient): Promise<number> => {
    const imported = await tx.transaction.findMany({
      where: {
        ...transactionWhere,
        externalRef: { startsWith: "finapi:" },
      },
      select: { externalRef: true },
    });
    const transactions = await tx.transaction.deleteMany({ where: transactionWhere });

    const refs = imported
      .map((row) => row.externalRef)
      .filter((ref): ref is string => typeof ref === "string" && ref.startsWith("finapi:"));
    if (refs.length > 0) {
      await tx.bankIgnoredTransaction.createMany({
        data: refs.map((externalRef) => ({
          workspaceId,
          externalRef,
          reason: "purged_retention",
        })),
        skipDuplicates: true,
      });
    }

    const budgets = await tx.budget.deleteMany({ where: budgetWhere });
    return transactions.count + budgets.count;
  };

  // When called by the retention job the caller's transaction already owns the purge
  // and the audit entry; standalone callers keep their own transaction for tombstones.
  if (client) {
    return purge(client);
  }

  return getPrisma().$transaction(purge);
}

/** Aggregates: daily Copilot seat and usage snapshots older than the cutoff day. */
export async function pruneAggregates(
  input: {
    workspaceId: string;
    olderThan: Date;
    dryRun?: boolean;
  },
  client?: Prisma.TransactionClient,
): Promise<number> {
  const prisma = client ?? getPrisma();
  const where = { workspaceId: input.workspaceId, day: { lt: input.olderThan } };

  if (input.dryRun) {
    const [seats, usage] = await Promise.all([
      prisma.copilotSeatSnapshot.count({ where }),
      prisma.copilotUsageDay.count({ where }),
    ]);
    return seats + usage;
  }

  const [seats, usage] = await Promise.all([
    prisma.copilotSeatSnapshot.deleteMany({ where }),
    prisma.copilotUsageDay.deleteMany({ where }),
  ]);
  return seats.count + usage.count;
}
