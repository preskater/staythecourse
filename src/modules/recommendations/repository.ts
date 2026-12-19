import { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import type { Viewer } from "@/modules/identity/scope";
import type {
  RecommendationConfidence,
  RecommendationDecisionRecord,
  RecommendationOutcome,
  RecommendationStatus,
} from "./domain";

/**
 * Recommendation framework persistence (M17-01).
 *
 * Reads and outcome writes live here; kind-specific decisions are written inside the
 * same transaction as the change they apply (see the budget repository), so an
 * acceptance and its envelope move together or not at all. Every statement filters on
 * the workspace; no function deletes a decision.
 */

const RECOMMENDATION_SELECT = {
  id: true,
  userId: true,
  kind: true,
  subjectKey: true,
  periodKey: true,
  formulaVersion: true,
  confidence: true,
  evidence: true,
  proposedAction: true,
  previousState: true,
  status: true,
  snoozedUntil: true,
  decidedAt: true,
  undoneAt: true,
  outcomeCode: true,
  outcomeEvidence: true,
  outcomeRecordedAt: true,
} as const;

/** Declared structurally, so the mapper does not depend on the generated client type. */
type RecommendationRow = {
  id: string;
  userId: string | null;
  kind: string;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: string;
  evidence: unknown;
  proposedAction: unknown;
  previousState: unknown;
  status: string;
  snoozedUntil: Date | null;
  decidedAt: Date;
  undoneAt: Date | null;
  outcomeCode: string | null;
  outcomeEvidence: unknown;
  outcomeRecordedAt: Date | null;
};

function toRecord(row: RecommendationRow): RecommendationDecisionRecord {
  return {
    ...row,
    confidence: row.confidence as RecommendationConfidence,
    status: row.status as RecommendationStatus,
  };
}

/** Thrown when a current decision already exists for this proposal identity. */
export class RecommendationAlreadyDecidedError extends Error {
  constructor() {
    super("A current decision already exists for this recommendation.");
    this.name = "RecommendationAlreadyDecidedError";
  }
}

/** The proposal fields any kind hands to the shared decision writer. */
export type OpenRecommendationDecisionInput = {
  kind: string;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: RecommendationConfidence;
  evidence: unknown;
  proposedAction: unknown;
};

/**
 * Writes one open decision (accept, dismiss or snooze) into the shared framework row,
 * inside the caller's transaction so an accepted change and its decision stay together.
 *
 * An absent row is created; an undone or snoozed row is transitioned. An acceptance or
 * dismissal already in force is refused so a replayed request can never overwrite a
 * decision.
 */
export async function writeOpenRecommendationDecision(
  tx: Prisma.TransactionClient,
  viewer: Viewer,
  proposal: OpenRecommendationDecisionInput,
  decision: {
    status: Extract<RecommendationStatus, "ACCEPTED" | "DISMISSED" | "SNOOZED">;
    snoozedUntil: Date | null;
  },
): Promise<string> {
  const existing = await tx.recommendation.findUnique({
    where: {
      workspaceId_kind_subjectKey_periodKey_formulaVersion: {
        workspaceId: viewer.workspaceId,
        kind: proposal.kind,
        subjectKey: proposal.subjectKey,
        periodKey: proposal.periodKey,
        formulaVersion: proposal.formulaVersion,
      },
    },
    select: { id: true, status: true },
  });

  const fields = {
    userId: viewer.userId,
    confidence: proposal.confidence,
    evidence: proposal.evidence as Prisma.InputJsonObject,
    proposedAction: proposal.proposedAction as Prisma.InputJsonObject,
    status: decision.status,
    snoozedUntil: decision.snoozedUntil,
    undoneAt: null,
    outcomeCode: null,
    outcomeEvidence: Prisma.DbNull,
    outcomeRecordedAt: null,
    decidedAt: new Date(),
  };

  if (!existing) {
    const created = await tx.recommendation.create({
      data: {
        workspaceId: viewer.workspaceId,
        kind: proposal.kind,
        subjectKey: proposal.subjectKey,
        periodKey: proposal.periodKey,
        formulaVersion: proposal.formulaVersion,
        previousState: Prisma.DbNull,
        ...fields,
      },
      select: { id: true },
    });
    return created.id;
  }

  if (existing.status === "ACCEPTED" || existing.status === "DISMISSED") {
    throw new RecommendationAlreadyDecidedError();
  }

  const { count } = await tx.recommendation.updateMany({
    where: {
      id: existing.id,
      workspaceId: viewer.workspaceId,
      status: { in: ["UNDONE", "SNOOZED"] },
    },
    data: { ...fields, previousState: Prisma.DbNull },
  });
  if (count !== 1) {
    throw new RecommendationAlreadyDecidedError();
  }
  return existing.id;
}

/** The most recent accepted recommendations of one kind, newest decision first. */
export async function listAcceptedRecommendations(
  viewer: Viewer,
  kind: string,
  options: { take?: number } = {},
): Promise<RecommendationDecisionRecord[]> {
  const take = Math.min(Math.max(options.take ?? 20, 1), 50);
  const rows = await getPrisma().recommendation.findMany({
    where: { workspaceId: viewer.workspaceId, kind, status: "ACCEPTED" },
    orderBy: [{ decidedAt: "desc" }, { id: "desc" }],
    take,
    select: RECOMMENDATION_SELECT,
  });

  return rows.map(toRecord);
}

/** Every decision recorded for one kind, period and formula version. */
export async function listRecommendationDecisions(
  viewer: Viewer,
  filter: { kind: string; periodKey: string; formulaVersion: number },
): Promise<RecommendationDecisionRecord[]> {
  const rows = await getPrisma().recommendation.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      kind: filter.kind,
      periodKey: filter.periodKey,
      formulaVersion: filter.formulaVersion,
    },
    orderBy: [{ decidedAt: "desc" }, { id: "desc" }],
    select: RECOMMENDATION_SELECT,
  });

  return rows.map(toRecord);
}

/**
 * Records an accepted recommendation's outcome, once.
 *
 * `false` means nothing was written: the row is no longer accepted or already carries
 * an outcome. The condition stays in the `where` clause so a concurrent reader cannot
 * overwrite an outcome already measured.
 */
export async function recordRecommendationOutcome(
  viewer: Viewer,
  recommendationId: string,
  outcome: RecommendationOutcome,
): Promise<boolean> {
  const { count } = await getPrisma().recommendation.updateMany({
    where: {
      id: recommendationId,
      workspaceId: viewer.workspaceId,
      status: "ACCEPTED",
      outcomeRecordedAt: null,
    },
    data: {
      outcomeCode: outcome.code,
      outcomeEvidence: outcome.evidence as Prisma.InputJsonObject,
      outcomeRecordedAt: new Date(),
    },
  });

  return count === 1;
}
