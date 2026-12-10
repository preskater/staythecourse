import { getPrisma } from "@/lib/db";
import type { AgentRunResult } from "./run";
import {
  MAX_METRIC_RUNS,
  type AgentLinkInput,
  type AgentPerformanceInput,
  type AgentRunMetricInput,
} from "./metrics";
import type { AgentRunOutcome, AgentTaskType } from "./taxonomy";

/**
 * Read side of the agent performance report (M13-05). Workspace-scoped.
 *
 * The run history is bounded, newest ingestion first: a report over an unbounded
 * table would eventually stop rendering. `truncated` says the bound was hit, so the
 * page can state that the figures are partial instead of pretending they are whole.
 *
 * `initiator` is deliberately not selected: no per-developer figure can be built
 * from this source.
 */
export async function readAgentPerformance(workspaceId: string): Promise<AgentPerformanceInput> {
  const prisma = getPrisma();
  const rows = await prisma.agentRun.findMany({
    where: { workspaceId },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: MAX_METRIC_RUNS + 1,
    select: {
      id: true,
      taskType: true,
      result: true,
      outcome: true,
      startedAt: true,
      endedAt: true,
      retries: true,
      agentVersion: {
        select: { version: true, agent: { select: { id: true, name: true } } },
      },
      costs: { select: { costEntry: { select: { amount: true, currency: true } } } },
      signals: { where: { kind: "DEFECT" }, select: { url: true } },
    },
  });

  const truncated = rows.length > MAX_METRIC_RUNS;
  const kept = truncated ? rows.slice(0, MAX_METRIC_RUNS) : rows;
  const runIds = kept.map((row) => row.id);

  const links = runIds.length
    ? await prisma.agentRunPullRequest.findMany({
        where: { runId: { in: runIds } },
        select: {
          runId: true,
          pullRequest: {
            select: {
              id: true,
              repository: true,
              number: true,
              title: true,
              url: true,
              firstReviewAt: true,
              reviewsCount: true,
              commitsCount: true,
              reviews: { select: { state: true } },
              commits: { select: { committedAt: true } },
            },
          },
        },
      })
    : [];

  const runs: AgentRunMetricInput[] = kept.map((row) => ({
    runId: row.id,
    agentId: row.agentVersion.agent.id,
    agentName: row.agentVersion.agent.name,
    version: row.agentVersion.version,
    taskType: row.taskType as AgentTaskType,
    result: row.result as AgentRunResult | null,
    outcome: row.outcome as AgentRunOutcome,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    retries: row.retries,
    costs: row.costs.map(({ costEntry }) => ({
      amount: costEntry.amount,
      currency: costEntry.currency,
    })),
    defectUrls: [...new Set(row.signals.map((signal) => signal.url))],
  }));

  const linkRows: AgentLinkInput[] = links.map((link) => ({
    runId: link.runId,
    pullRequest: link.pullRequest,
  }));

  return { runs, links: linkRows, truncated };
}
