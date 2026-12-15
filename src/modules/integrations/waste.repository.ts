import { monthRange } from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import type { AgentRunResult } from "@/modules/agents/run";
import type { AgentRunOutcome } from "@/modules/agents/taxonomy";
import type { CiMinuteRateInput } from "./actions-costs";
import type { CiRunnerKind } from "./domain";
import {
  buildWasteReport,
  type WasteAgentRunInput,
  type WasteCiJobInput,
  type WasteCiRunInput,
  type WastePullRequestInput,
  type WasteReport,
  type WasteTruncated,
} from "./waste";

/**
 * Read side of the waste findings (M17-04). Workspace-scoped and bounded to one
 * calendar month. Selects no author, reviewer, initiator or content field: findings
 * are aggregate observations, never a per-person measure. Agent and pull-request
 * reads are skipped entirely when the `agents` module is inactive.
 */

export const MAX_WASTE_AGENT_RUNS = 5_000;
export const MAX_WASTE_PULL_REQUESTS = 2_000;
export const MAX_WASTE_CI_RUNS = 5_000;
export const MAX_WASTE_CI_JOBS = 5_000;

export type WasteInputs = {
  agentRuns: WasteAgentRunInput[];
  pullRequests: WastePullRequestInput[];
  ciRuns: WasteCiRunInput[];
  ciJobs: WasteCiJobInput[];
  ciRates: CiMinuteRateInput[];
  truncated: WasteTruncated;
};

export async function readWasteInputs(
  workspaceId: string,
  monthKey: string,
  options: { includeAgents: boolean },
): Promise<WasteInputs> {
  const month = monthRange(
    Number(monthKey.slice(0, 4)),
    Number(monthKey.slice(5, 7)),
  );
  const prisma = getPrisma();

  const [agentRunRows, pullRequestRows, ciJobRows, ciRunRows, rateRows] = await Promise.all([
    options.includeAgents
      ? prisma.agentRun.findMany({
          where: {
            workspaceId,
            createdAt: { gte: month.start, lt: month.end },
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: MAX_WASTE_AGENT_RUNS + 1,
          select: {
            result: true,
            outcome: true,
            createdAt: true,
            costs: {
              select: { costEntry: { select: { amount: true, currency: true } } },
            },
          },
        })
      : Promise.resolve(null),
    options.includeAgents
      ? prisma.pullRequestSnapshot.findMany({
          where: {
            connection: { workspaceId },
            providerUpdatedAt: { gte: month.start, lt: month.end },
            agentRuns: { some: {} },
          },
          orderBy: [{ providerUpdatedAt: "asc" }, { id: "asc" }],
          take: MAX_WASTE_PULL_REQUESTS + 1,
          select: {
            provider: true,
            providerUpdatedAt: true,
            firstReviewAt: true,
            reviewsCount: true,
            commitsCount: true,
            childrenTruncated: true,
            reviews: { select: { state: true } },
            commits: { select: { committedAt: true } },
          },
        })
      : Promise.resolve(null),
    prisma.ciJobSnapshot.findMany({
      where: {
        connection: { workspaceId },
        startedAt: { gte: month.start, lt: month.end },
      },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
      take: MAX_WASTE_CI_JOBS + 1,
      select: {
        connectionId: true,
        conclusion: true,
        runAttempt: true,
        runnerClass: true,
        runnerKind: true,
        startedAt: true,
        completedAt: true,
      },
    }),
    prisma.ciRunSnapshot.findMany({
      where: { connection: { workspaceId } },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
      take: MAX_WASTE_CI_RUNS + 1,
      select: {
        connectionId: true,
        externalId: true,
        repository: true,
        workflowName: true,
        branch: true,
        conclusion: true,
        startedAt: true,
      },
    }),
    prisma.ciMinuteRate.findMany({
      where: { workspaceId },
      select: {
        connectionId: true,
        runnerClass: true,
        kind: true,
        amountPerMinute: true,
        factor: true,
        currency: true,
        effectiveFrom: true,
      },
    }),
  ]);

  const truncated: WasteTruncated = {
    agentRuns: (agentRunRows?.length ?? 0) > MAX_WASTE_AGENT_RUNS,
    pullRequests: (pullRequestRows?.length ?? 0) > MAX_WASTE_PULL_REQUESTS,
    ciRuns: ciRunRows.length > MAX_WASTE_CI_RUNS,
    ciJobs: ciJobRows.length > MAX_WASTE_CI_JOBS,
  };

  return {
    agentRuns: (agentRunRows ?? []).slice(0, MAX_WASTE_AGENT_RUNS).map((row) => ({
      result: row.result as AgentRunResult | null,
      outcome: row.outcome as AgentRunOutcome,
      createdAt: row.createdAt,
      costs: row.costs.map(({ costEntry }) => ({
        amount: costEntry.amount,
        currency: costEntry.currency,
      })),
    })),
    pullRequests: (pullRequestRows ?? []).slice(0, MAX_WASTE_PULL_REQUESTS).map((row) => ({
      provider: row.provider,
      providerUpdatedAt: row.providerUpdatedAt,
      firstReviewAt: row.firstReviewAt,
      reviewsCount: row.reviewsCount,
      commitsCount: row.commitsCount,
      childrenTruncated: row.childrenTruncated,
      reviews: row.reviews.map((review) => ({ state: review.state })),
      commits: row.commits.map((commit) => ({ committedAt: commit.committedAt })),
    })),
    ciRuns: ciRunRows.slice(0, MAX_WASTE_CI_RUNS).map((row) => ({
      connectionId: row.connectionId,
      externalId: row.externalId,
      repository: row.repository,
      workflowName: row.workflowName,
      branch: row.branch,
      conclusion: row.conclusion,
      startedAt: row.startedAt,
    })),
    ciJobs: ciJobRows.slice(0, MAX_WASTE_CI_JOBS).map((row) => ({
      connectionId: row.connectionId,
      conclusion: row.conclusion,
      runAttempt: row.runAttempt,
      runnerClass: row.runnerClass,
      runnerKind: row.runnerKind as CiRunnerKind | null,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
    })),
    ciRates: rateRows.map((row) => ({
      connectionId: row.connectionId,
      runnerClass: row.runnerClass,
      kind: row.kind as CiRunnerKind,
      amountPerMinute: row.amountPerMinute,
      factor: row.factor,
      currency: row.currency,
      effectiveFrom: row.effectiveFrom,
    })),
    truncated,
  };
}

export async function readWasteReport(
  workspaceId: string,
  monthKey: string,
  options: { includeAgents: boolean },
): Promise<WasteReport> {
  const inputs = await readWasteInputs(workspaceId, monthKey, options);
  return buildWasteReport({
    monthKey,
    agentRuns: inputs.agentRuns,
    pullRequests: inputs.pullRequests,
    ciRuns: inputs.ciRuns,
    ciJobs: inputs.ciJobs,
    ciRates: inputs.ciRates,
    includeAgents: options.includeAgents,
    truncated: inputs.truncated,
  });
}
