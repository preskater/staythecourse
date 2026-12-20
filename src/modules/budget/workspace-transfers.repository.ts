import type Decimal from "decimal.js";
import { randomUUID } from "node:crypto";
import { getPrisma } from "@/lib/db";
import type { Currency } from "@/lib/money";
import { writableBy, type RecordScope, type Viewer } from "@/modules/identity/scope";
import { signedTransferLegs } from "./transfers";
import type { WorkspaceTransferFlow } from "./workspace-transfers";

/**
 * Persistence of typed transfers between a company workspace and a personal or family
 * workspace (M10-06).
 *
 * The `WorkspaceTransfer` row's id is the shared `transferGroupId` of the two legs, so
 * the pair is found and deleted as one thing. Both legs are ordinary TRANSFER rows in
 * their own workspaces: each workspace's totals keep reading them by sign, and nothing
 * aggregates the two sides together.
 */

export type WorkspaceTransferRecord = {
  id: string;
  flow: WorkspaceTransferFlow;
  fromWorkspaceId: string;
  toWorkspaceId: string;
  userId: string;
  createdAt: Date;
};

export type WorkspaceTransferLeg = {
  id: string;
  workspaceId: string;
  scope: RecordScope;
  externalRef: string | null;
};

export type CreateWorkspaceTransferInput = {
  userId: string;
  flow: WorkspaceTransferFlow;
  fromWorkspaceId: string;
  toWorkspaceId: string;
  fromAccountId: string;
  toAccountId: string;
  currency: Currency;
  /** Positive magnitude; the source leg is its negation, the destination leg its copy. */
  amount: Decimal;
  operationDate: Date;
  sourceLabel: string;
  destinationLabel: string;
  notes: string | null;
};

/**
 * Writes the typed record and both legs in a single database transaction: either the
 * pair exists on both sides or nothing is written. No category is attached, like any
 * internal transfer.
 */
export async function createWorkspaceTransfer(
  input: CreateWorkspaceTransferInput,
): Promise<{ groupId: string; transactionIds: string[] }> {
  const prisma = getPrisma();
  const groupId = randomUUID();
  const legs = signedTransferLegs(input.amount);

  const shared = {
    userId: input.userId,
    scope: "PRIVATE" as const,
    categoryId: null,
    type: "TRANSFER" as const,
    currency: input.currency,
    operationDate: input.operationDate,
    notes: input.notes,
    externalRef: null,
    transferGroupId: groupId,
  };

  const [, source, destination] = await prisma.$transaction([
    prisma.workspaceTransfer.create({
      data: {
        id: groupId,
        flow: input.flow,
        fromWorkspaceId: input.fromWorkspaceId,
        toWorkspaceId: input.toWorkspaceId,
        userId: input.userId,
      },
      select: { id: true },
    }),
    prisma.transaction.create({
      data: {
        ...shared,
        workspaceId: input.fromWorkspaceId,
        accountId: input.fromAccountId,
        label: input.sourceLabel.trim(),
        amount: legs.out.toFixed(2),
      },
      select: { id: true },
    }),
    prisma.transaction.create({
      data: {
        ...shared,
        workspaceId: input.toWorkspaceId,
        accountId: input.toAccountId,
        label: input.destinationLabel.trim(),
        amount: legs.in.toFixed(2),
      },
      select: { id: true },
    }),
  ]);

  return { groupId, transactionIds: [source.id, destination.id] };
}

/**
 * The typed record behind a group, when the viewer's active workspace is one of its
 * two sides. `null` means an internal transfer or an unknown group.
 */
export async function findWorkspaceTransfer(
  viewer: Viewer,
  transferGroupId: string,
): Promise<WorkspaceTransferRecord | null> {
  const row = await getPrisma().workspaceTransfer.findFirst({
    where: {
      id: transferGroupId,
      OR: [
        { fromWorkspaceId: viewer.workspaceId },
        { toWorkspaceId: viewer.workspaceId },
      ],
    },
    select: {
      id: true,
      flow: true,
      fromWorkspaceId: true,
      toWorkspaceId: true,
      userId: true,
      createdAt: true,
    },
  });

  return row
    ? { ...row, flow: row.flow as WorkspaceTransferFlow }
    : null;
}

/**
 * Both legs of a typed transfer the viewer may write, one per workspace. The caller
 * has already checked the viewer's write access on both sides; a shorter list means
 * the pair is incomplete or no longer writable.
 */
export async function listWorkspaceTransferLegs(
  viewer: Viewer,
  transferGroupId: string,
): Promise<WorkspaceTransferLeg[]> {
  const rows = await getPrisma().transaction.findMany({
    where: { transferGroupId, ...writableBy(viewer) },
    select: { id: true, workspaceId: true, scope: true, externalRef: true },
  });

  return rows.map((row) => ({
    id: row.id,
    workspaceId: row.workspaceId,
    scope: row.scope as RecordScope,
    externalRef: row.externalRef,
  }));
}

/**
 * Deletes both legs and the typed record in one transaction. Guarded by the same
 * writability scope as any ledger write, and refuses when the pair is not exactly two
 * writable legs so a half-deleted group can never be produced here.
 */
export async function deleteWorkspaceTransfer(
  viewer: Viewer,
  transferGroupId: string,
): Promise<{ deleted: boolean; deletedCount: number }> {
  return getPrisma().$transaction(async (tx) => {
    const legs = await tx.transaction.findMany({
      where: { transferGroupId, ...writableBy(viewer) },
      select: { workspaceId: true, externalRef: true },
    });

    if (legs.length !== 2) {
      return { deleted: false, deletedCount: 0 };
    }

    const ignoredRefs = legs.flatMap((leg) =>
      typeof leg.externalRef === "string" && leg.externalRef.startsWith("finapi:")
        ? [{ workspaceId: leg.workspaceId, externalRef: leg.externalRef }]
        : [],
    );

    await tx.workspaceTransfer.deleteMany({ where: { id: transferGroupId } });
    const { count } = await tx.transaction.deleteMany({
      where: { transferGroupId, ...writableBy(viewer) },
    });

    if (ignoredRefs.length > 0) {
      await tx.bankIgnoredTransaction.createMany({
        data: ignoredRefs.map((ref) => ({ ...ref, reason: "deleted_imported" })),
        skipDuplicates: true,
      });
    }

    return { deleted: count > 0, deletedCount: count };
  });
}

/**
 * Flow type of each typed transfer among the listed group identifiers. Used to label
 * the operations table; an internal transfer's group id simply has no entry.
 */
export async function listWorkspaceTransferFlows(
  workspaceId: string,
  groupIds: readonly string[],
): Promise<Map<string, WorkspaceTransferFlow>> {
  if (groupIds.length === 0) {
    return new Map();
  }

  const rows = await getPrisma().workspaceTransfer.findMany({
    where: {
      id: { in: [...groupIds] },
      OR: [{ fromWorkspaceId: workspaceId }, { toWorkspaceId: workspaceId }],
    },
    select: { id: true, flow: true },
  });

  return new Map(rows.map((row) => [row.id, row.flow as WorkspaceTransferFlow]));
}
