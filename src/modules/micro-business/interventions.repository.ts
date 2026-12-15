import type { Prisma } from "@/generated/prisma/client";
import { isUniqueConstraintError } from "@/lib/actions";
import { getPrisma } from "@/lib/db";
import type { Viewer } from "@/modules/identity/scope";
import {
  RecommendationAlreadyDecidedError,
  writeOpenRecommendationDecision,
} from "@/modules/recommendations/repository";
import type { AgentRunSignalKind } from "@/modules/agents/run";
import {
  COMMERCIAL_INTERVENTION_KIND,
  parseInterventionPreviousState,
  type InterventionDraftContent,
  type InterventionDraftKind,
  type InterventionPullRequestInput,
  type InterventionRecommendation,
  type InterventionReworkSignalInput,
} from "./interventions";

/**
 * Persistence for commercial interventions (M17-05): bounded input reads for the
 * signal rules and the decision/draft writes. Workspace-scoped; no author, title,
 * description or content field is selected for pull requests or signals. Accepting
 * writes the recommendation and its draft in one transaction; nothing is ever sent.
 */

export const MAX_INTERVENTION_PULL_REQUESTS = 5_000;
export const MAX_INTERVENTION_REWORK_SIGNALS = 5_000;
export const MAX_INTERVENTION_DRAFTS = 100;

/** Pull requests updated in `[from, toExclusive)`, metadata only. */
export async function listInterventionPullRequests(
  workspaceId: string,
  range: { from: Date; toExclusive: Date },
): Promise<{ pullRequests: InterventionPullRequestInput[]; truncated: boolean }> {
  const rows = await getPrisma().pullRequestSnapshot.findMany({
    where: {
      connection: { workspaceId },
      providerUpdatedAt: { gte: range.from, lt: range.toExclusive },
    },
    orderBy: [{ providerUpdatedAt: "asc" }, { id: "asc" }],
    take: MAX_INTERVENTION_PULL_REQUESTS + 1,
    select: {
      repository: true,
      providerUpdatedAt: true,
      reviewsCount: true,
      commitsCount: true,
      firstReviewAt: true,
      reviews: { select: { state: true } },
      commits: { select: { committedAt: true } },
    },
  });
  const truncated = rows.length > MAX_INTERVENTION_PULL_REQUESTS;

  const pullRequests = (truncated ? rows.slice(0, MAX_INTERVENTION_PULL_REQUESTS) : rows).map(
    (row) => ({
      repository: row.repository,
      providerUpdatedAt: row.providerUpdatedAt,
      reviewsCount: row.reviewsCount,
      commitsCount: row.commitsCount,
      firstReviewAt: row.firstReviewAt,
      reviews: row.reviews.map((review) => ({ state: review.state })),
      commits: row.commits.map((commit) => ({ committedAt: commit.committedAt })),
    }),
  );

  return { pullRequests, truncated };
}

/** Rework signals created in `[from, toExclusive)` with the repositories of linked PRs. */
export async function listInterventionReworkSignals(
  workspaceId: string,
  range: { from: Date; toExclusive: Date },
): Promise<{ signals: InterventionReworkSignalInput[]; truncated: boolean }> {
  const rows = await getPrisma().agentRunSignal.findMany({
    where: {
      run: { workspaceId },
      createdAt: { gte: range.from, lt: range.toExclusive },
      kind: { in: ["REVERT", "DEFECT", "ROLLBACK"] },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: MAX_INTERVENTION_REWORK_SIGNALS + 1,
    select: {
      kind: true,
      url: true,
      createdAt: true,
      run: {
        select: {
          pullRequests: {
            select: { pullRequest: { select: { repository: true } } },
          },
        },
      },
    },
  });
  const truncated = rows.length > MAX_INTERVENTION_REWORK_SIGNALS;

  const signals = (truncated ? rows.slice(0, MAX_INTERVENTION_REWORK_SIGNALS) : rows).map(
    (row) => ({
      kind: row.kind as AgentRunSignalKind,
      url: row.url,
      createdAt: row.createdAt,
      repositories: [
        ...new Set(
          row.run.pullRequests.map(({ pullRequest }) => pullRequest.repository),
        ),
      ],
    }),
  );

  return { signals, truncated };
}

export type InterventionDraftRecord = {
  id: string;
  recommendationId: string;
  projectId: string | null;
  clientId: string | null;
  currency: string | null;
  kind: InterventionDraftKind;
  title: string;
  body: string;
  createdAt: Date;
};

/** Drafts of this workspace, optionally restricted to given accepted recommendations. */
export async function listInterventionDrafts(
  viewer: Viewer,
  recommendationIds?: readonly string[],
): Promise<InterventionDraftRecord[]> {
  const rows = await getPrisma().interventionDraft.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      ...(recommendationIds ? { recommendationId: { in: [...recommendationIds] } } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_INTERVENTION_DRAFTS,
    select: {
      id: true,
      recommendationId: true,
      projectId: true,
      clientId: true,
      currency: true,
      kind: true,
      title: true,
      body: true,
      createdAt: true,
    },
  });

  return rows.map((row) => ({
    ...row,
    kind: row.kind as InterventionDraftKind,
  }));
}

export type InterventionDecisionResult =
  | { status: "ok"; recommendationId: string; draftId: string }
  | { status: "already" };

/**
 * Accepts a commercial intervention: records the decision and creates its draft in
 * one transaction. Nothing is sent; `previousState` keeps the draft id for strict undo.
 */
export async function applyCommercialInterventionDecision(
  viewer: Viewer,
  input: { recommendation: InterventionRecommendation; draft: InterventionDraftContent },
): Promise<InterventionDecisionResult> {
  let recommendationId = "";
  let draftId = "";

  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(
        tx,
        viewer,
        input.recommendation,
        { status: "ACCEPTED", snoozedUntil: null },
      );
      const created = await tx.interventionDraft.create({
        data: {
          workspaceId: viewer.workspaceId,
          recommendationId,
          projectId: input.draft.projectId,
          clientId: input.draft.clientId,
          currency: input.draft.currency,
          kind: input.draft.kind,
          title: input.draft.title,
          body: input.draft.body,
          createdById: viewer.userId,
        },
        select: { id: true },
      });
      draftId = created.id;
      const previousState: Prisma.InputJsonObject = { createdDraftId: created.id };
      await tx.recommendation.update({
        where: { id: recommendationId },
        data: { previousState },
      });
    });
    return { status: "ok", recommendationId, draftId };
  } catch (error) {
    if (
      error instanceof RecommendationAlreadyDecidedError ||
      isUniqueConstraintError(error)
    ) {
      return { status: "already" };
    }
    throw error;
  }
}

export type SimpleInterventionDecisionResult =
  | { status: "ok"; recommendationId: string }
  | { status: "already" };

/** Dismisses a suggestion; creates no draft. */
export async function dismissCommercialInterventionDecision(
  viewer: Viewer,
  input: { recommendation: InterventionRecommendation },
): Promise<SimpleInterventionDecisionResult> {
  let recommendationId = "";
  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(
        tx,
        viewer,
        input.recommendation,
        { status: "DISMISSED", snoozedUntil: null },
      );
    });
    return { status: "ok", recommendationId };
  } catch (error) {
    if (
      error instanceof RecommendationAlreadyDecidedError ||
      isUniqueConstraintError(error)
    ) {
      return { status: "already" };
    }
    throw error;
  }
}

/** Defers a suggestion; creates no draft. */
export async function snoozeCommercialInterventionDecision(
  viewer: Viewer,
  input: { recommendation: InterventionRecommendation; snoozedUntil: Date },
): Promise<SimpleInterventionDecisionResult> {
  let recommendationId = "";
  try {
    await getPrisma().$transaction(async (tx) => {
      recommendationId = await writeOpenRecommendationDecision(
        tx,
        viewer,
        input.recommendation,
        { status: "SNOOZED", snoozedUntil: input.snoozedUntil },
      );
    });
    return { status: "ok", recommendationId };
  } catch (error) {
    if (
      error instanceof RecommendationAlreadyDecidedError ||
      isUniqueConstraintError(error)
    ) {
      return { status: "already" };
    }
    throw error;
  }
}

export type InterventionUndoResult =
  | { status: "ok"; deletedDraftId: string }
  | { status: "not_found" }
  | { status: "not_accepted" }
  | { status: "changed" };

class UndoNotAcceptedError extends Error {}
class UndoChangedError extends Error {}

/**
 * Strict undo: the acceptance is reverted and the draft it created is deleted only
 * while that draft row still exists for this recommendation. Nothing was sent, so
 * deleting the draft is the full restoration; a missing/changed draft refuses.
 */
export async function undoCommercialInterventionDecision(
  viewer: Viewer,
  recommendationId: string,
): Promise<InterventionUndoResult> {
  try {
    return await getPrisma().$transaction(async (tx) => {
      const row = await tx.recommendation.findFirst({
        where: {
          id: recommendationId,
          workspaceId: viewer.workspaceId,
          kind: COMMERCIAL_INTERVENTION_KIND,
        },
        select: { id: true, status: true, previousState: true },
      });
      if (!row) {
        return { status: "not_found" };
      }
      if (row.status !== "ACCEPTED") {
        return { status: "not_accepted" };
      }
      const previous = parseInterventionPreviousState(row.previousState);
      if (!previous) {
        throw new UndoChangedError();
      }
      const { count: draftCount } = await tx.interventionDraft.deleteMany({
        where: {
          id: previous.createdDraftId,
          workspaceId: viewer.workspaceId,
          recommendationId: row.id,
        },
      });
      if (draftCount !== 1) {
        throw new UndoChangedError();
      }
      const { count } = await tx.recommendation.updateMany({
        where: { id: row.id, workspaceId: viewer.workspaceId, status: "ACCEPTED" },
        data: { status: "UNDONE", undoneAt: new Date(), userId: viewer.userId },
      });
      if (count !== 1) {
        throw new UndoNotAcceptedError();
      }
      return { status: "ok", deletedDraftId: previous.createdDraftId };
    });
  } catch (error) {
    if (error instanceof UndoChangedError) {
      return { status: "changed" };
    }
    if (error instanceof UndoNotAcceptedError) {
      return { status: "not_accepted" };
    }
    throw error;
  }
}
