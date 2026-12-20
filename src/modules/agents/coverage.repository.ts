import Decimal from "decimal.js";
import { getPrisma } from "@/lib/db";
import type { CoverageCostEntry, CoverageRunInput } from "./coverage";
import { MAX_METRIC_RUNS } from "./metrics";
import type { AgentRunOutcome } from "./taxonomy";

/**
 * Read side of the agent cost coverage metrics (M15-04). Workspace-scoped, bounded to
 * the newest `MAX_METRIC_RUNS` runs like the agent performance report (M13-05).
 * `truncated` says the bound was hit, so the page states the figures are partial.
 *
 * `initiator` is deliberately not selected: no per-developer figure can be built.
 */
export async function readCoverageRuns(
  workspaceId: string,
): Promise<{ runs: CoverageRunInput[]; truncated: boolean }> {
  const rows = await getPrisma().agentRun.findMany({
    where: { workspaceId },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: MAX_METRIC_RUNS + 1,
    select: {
      id: true,
      outcome: true,
      costs: {
        select: {
          costEntry: {
            select: {
              id: true,
              amount: true,
              currency: true,
              periodStart: true,
              projectId: true,
              allocations: { select: { amount: true, projectId: true } },
            },
          },
        },
      },
      pullRequests: {
        select: { pullRequest: { select: { id: true, state: true } } },
      },
      signals: { select: { kind: true, url: true } },
    },
  });

  const truncated = rows.length > MAX_METRIC_RUNS;
  const kept = truncated ? rows.slice(0, MAX_METRIC_RUNS) : rows;

  const runs: CoverageRunInput[] = kept.map((row) => {
    const costs: CoverageCostEntry[] = row.costs.map(({ costEntry }) => ({
      id: costEntry.id,
      amount: new Decimal(costEntry.amount.toString()),
      currency: costEntry.currency.trim(),
      periodStart: costEntry.periodStart,
      projectId: costEntry.projectId,
      allocations: costEntry.allocations.map((allocation) => ({
        projectId: allocation.projectId,
        amount: new Decimal(allocation.amount.toString()),
      })),
    }));

    return {
      runId: row.id,
      outcome: row.outcome as AgentRunOutcome,
      costs,
      pullRequestIds: row.pullRequests.map(({ pullRequest }) => pullRequest.id),
      mergedPullRequestIds: row.pullRequests
        .filter(({ pullRequest }) => pullRequest.state === "MERGED")
        .map(({ pullRequest }) => pullRequest.id),
      reworkSignals: row.signals.map((signal) => ({ kind: signal.kind, url: signal.url })),
    };
  });

  return { runs, truncated };
}
