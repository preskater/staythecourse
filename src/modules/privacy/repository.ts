import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import type { CapturedContent, ConnectionConsentKind } from "./domain";

/**
 * Telemetry privacy persistence (M18-03).
 *
 * Consent defaults to off. Only the workspace owner changes consent or deletes
 * captured content; the actor's membership is re-read in each transaction. Captured
 * content lives in `AgentRunContent`, isolated from run metadata: normal run queries
 * and exports never select it, and no function here returns its text.
 */

export type ConsentStateSummary = {
  workspaceConsent: boolean;
  integrationConnections: readonly {
    id: string;
    provider: string;
    instanceUrl: string;
    contentCaptureConsent: boolean;
  }[];
  aiConnections: readonly {
    id: string;
    provider: string;
    instanceUrl: string;
    accountLabel: string | null;
    contentCaptureConsent: boolean;
  }[];
  capturedContent: {
    count: number;
    lastCapturedAt: Date | null;
  };
};

/** Consent states and content counters only: never the captured text. */
export async function readConsentState(workspaceId: string): Promise<ConsentStateSummary> {
  const prisma = getPrisma();
  const [workspace, integrations, aiConnections, count, latest] = await Promise.all([
    prisma.workspace.findFirst({
      where: { id: workspaceId },
      select: { contentCaptureConsent: true },
    }),
    prisma.integrationConnection.findMany({
      where: { workspaceId },
      orderBy: [{ provider: "asc" }, { id: "asc" }],
      select: {
        id: true,
        provider: true,
        instanceUrl: true,
        contentCaptureConsent: true,
      },
    }),
    prisma.aiProviderConnection.findMany({
      where: { workspaceId },
      orderBy: [{ provider: "asc" }, { instanceUrl: "asc" }],
      select: {
        id: true,
        provider: true,
        instanceUrl: true,
        accountLabel: true,
        contentCaptureConsent: true,
      },
    }),
    prisma.agentRunContent.count({ where: { workspaceId } }),
    prisma.agentRunContent.aggregate({
      where: { workspaceId },
      _max: { capturedAt: true },
    }),
  ]);

  return {
    workspaceConsent: workspace?.contentCaptureConsent ?? false,
    integrationConnections: integrations,
    aiConnections,
    capturedContent: {
      count,
      lastCapturedAt: latest._max.capturedAt ?? null,
    },
  };
}

/**
 * Serializes consent changes with content ingestion on the workspace row. Both
 * transactions take this row lock before reading or writing the flag, so a concurrent
 * opt-out either commits before the ingestion check (which then refuses) or after the
 * ingestion commit (and then deletes what it wrote).
 */
export async function lockWorkspaceContentConsent(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
}

/** Server-side gate used by ingestion inside its own transaction (after the lock). */
export async function isWorkspaceContentConsentGranted(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<boolean> {
  const workspace = await tx.workspace.findFirst({
    where: { id: workspaceId },
    select: { contentCaptureConsent: true },
  });

  return workspace?.contentCaptureConsent === true;
}

/**
 * Whether a connection-scoped ingestion has both gates: the workspace flag is checked
 * separately, this one reads the named connection in the same workspace. A missing or
 * foreign connection reads as no consent.
 */
export async function isConnectionContentConsentGranted(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; kind: ConnectionConsentKind; connectionId: string },
): Promise<boolean> {
  if (input.kind === "INTEGRATION") {
    const row = await tx.integrationConnection.findFirst({
      where: { id: input.connectionId, workspaceId: input.workspaceId },
      select: { contentCaptureConsent: true },
    });
    return row?.contentCaptureConsent === true;
  }

  if (input.kind === "AI_CONNECTION") {
    const row = await tx.aiProviderConnection.findFirst({
      where: { id: input.connectionId, workspaceId: input.workspaceId },
      select: { contentCaptureConsent: true },
    });
    return row?.contentCaptureConsent === true;
  }

  return false;
}

/**
 * Upserts captured content for one run. Known fields only update: an omitted prompt
 * or completion leaves the stored value untouched, so a thinner re-ingestion never
 * erases content. Callers must have checked workspace consent first, plus the source
 * connection's consent when the run names one.
 */
export async function saveAgentRunContent(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; runId: string; content: CapturedContent },
): Promise<void> {
  const data: { prompt?: string; completion?: string } = {};
  if (input.content.prompt !== undefined) {
    data.prompt = input.content.prompt;
  }
  if (input.content.completion !== undefined) {
    data.completion = input.content.completion;
  }

  await tx.agentRunContent.upsert({
    where: { runId: input.runId },
    create: {
      workspaceId: input.workspaceId,
      runId: input.runId,
      ...data,
    },
    update: data,
  });
}

async function actorOwnsWorkspace(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  actorId: string,
): Promise<boolean> {
  const actor = await tx.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId, userId: actorId } },
    select: { role: true },
  });

  return actor?.role === "OWNER";
}

export type WorkspaceConsentChangeResult =
  | { status: "ok"; deleted: number }
  | { status: "forbidden" }
  | { status: "invalid" };

/**
 * Turns workspace content consent on or off (owner only).
 *
 * Disabling deletes every captured content row of the workspace in the same
 * transaction: opt-out is immediate, never deferred. Enabling never restores content.
 */
export async function setWorkspaceContentConsent(input: {
  workspaceId: string;
  actorId: string;
  enabled: boolean;
}): Promise<WorkspaceConsentChangeResult> {
  if (typeof input.enabled !== "boolean") {
    return { status: "invalid" };
  }

  return getPrisma().$transaction(async (tx) => {
    if (!(await actorOwnsWorkspace(tx, input.workspaceId, input.actorId))) {
      return { status: "forbidden" as const };
    }

    await lockWorkspaceContentConsent(tx, input.workspaceId);

    let deleted = 0;
    await tx.workspace.update({
      where: { id: input.workspaceId },
      data: { contentCaptureConsent: input.enabled },
    });

    if (!input.enabled) {
      const result = await tx.agentRunContent.deleteMany({
        where: { workspaceId: input.workspaceId },
      });
      deleted = result.count;
    }

    return { status: "ok" as const, deleted };
  });
}

export type ConnectionConsentChangeResult = "ok" | "forbidden" | "not_found" | "invalid";

/** Sets one connection's content consent flag (owner only, workspace-scoped). */
export async function setConnectionContentConsent(input: {
  workspaceId: string;
  actorId: string;
  kind: ConnectionConsentKind;
  connectionId: string;
  enabled: boolean;
}): Promise<ConnectionConsentChangeResult> {
  if (
    typeof input.enabled !== "boolean" ||
    typeof input.connectionId !== "string" ||
    input.connectionId.trim() === ""
  ) {
    return "invalid";
  }

  return getPrisma().$transaction(async (tx) => {
    if (!(await actorOwnsWorkspace(tx, input.workspaceId, input.actorId))) {
      return "forbidden" as const;
    }

    await lockWorkspaceContentConsent(tx, input.workspaceId);

    if (input.kind === "INTEGRATION") {
      const updated = await tx.integrationConnection.updateMany({
        where: { id: input.connectionId, workspaceId: input.workspaceId },
        data: { contentCaptureConsent: input.enabled },
      });
      return updated.count === 1 ? ("ok" as const) : ("not_found" as const);
    }

    if (input.kind === "AI_CONNECTION") {
      const updated = await tx.aiProviderConnection.updateMany({
        where: { id: input.connectionId, workspaceId: input.workspaceId },
        data: { contentCaptureConsent: input.enabled },
      });
      return updated.count === 1 ? ("ok" as const) : ("not_found" as const);
    }

    return "invalid" as const;
  });
}

export type ContentDeletionResult =
  | { status: "ok"; deleted: number }
  | { status: "forbidden" };

/** First-class deletion of every captured content row of a workspace (owner only). */
export async function deleteWorkspaceCapturedContent(input: {
  workspaceId: string;
  actorId: string;
}): Promise<ContentDeletionResult> {
  return getPrisma().$transaction(async (tx) => {
    if (!(await actorOwnsWorkspace(tx, input.workspaceId, input.actorId))) {
      return { status: "forbidden" as const };
    }

    const deleted = await tx.agentRunContent.deleteMany({
      where: { workspaceId: input.workspaceId },
    });

    return { status: "ok" as const, deleted: deleted.count };
  });
}

/**
 * Deletes captured content older than the cutoff (M18-03 retention, wired by M18-06).
 * Workspace-scoped and safe to re-run; `dryRun` counts without deleting.
 */
export async function pruneAgentRunContent(
  input: {
    workspaceId: string;
    olderThan: Date;
    dryRun?: boolean;
  },
  client?: Prisma.TransactionClient,
): Promise<number> {
  const prisma = client ?? getPrisma();
  const where = { workspaceId: input.workspaceId, capturedAt: { lt: input.olderThan } };

  if (input.dryRun) {
    return prisma.agentRunContent.count({ where });
  }

  const deleted = await prisma.agentRunContent.deleteMany({ where });
  return deleted.count;
}
