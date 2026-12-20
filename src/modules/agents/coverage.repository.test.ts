import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import { MAX_METRIC_RUNS } from "./metrics";

const agentRun = { findMany: vi.fn() };

vi.mock("@/lib/db", () => ({ getPrisma: () => ({ agentRun }) }));

const { readCoverageRuns } = await import("./coverage.repository");

function runRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    outcome: "ACCEPTED",
    costs: [
      {
        costEntry: {
          id: "entry-1",
          amount: new Decimal("120.00"),
          currency: "EUR",
          periodStart: parseDateOnly("2026-05-01"),
          projectId: "P1",
          allocations: [{ amount: new Decimal("20.00"), projectId: "P2" }],
        },
      },
    ],
    pullRequests: [
      { pullRequest: { id: "pr-1", state: "MERGED" } },
      { pullRequest: { id: "pr-2", state: "OPEN" } },
    ],
    signals: [{ kind: "DEFECT", url: "https://example.test/1" }],
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  agentRun.findMany.mockResolvedValue([runRow("run-1")]);
});

describe("readCoverageRuns", () => {
  it("reads the workspace's newest runs, bounded, with costs, pull requests and signals", async () => {
    const result = await readCoverageRuns("ws-1");

    const args = agentRun.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ workspaceId: "ws-1" });
    expect(args.take).toBe(MAX_METRIC_RUNS + 1);
    expect(args.select).not.toHaveProperty("initiator");
    expect(result.truncated).toBe(false);

    const run = result.runs[0];
    expect(run).toMatchObject({ runId: "run-1", outcome: "ACCEPTED" });
    expect(run.costs[0]).toMatchObject({ id: "entry-1", currency: "EUR", projectId: "P1" });
    expect(run.costs[0].amount.toFixed(2)).toBe("120.00");
    expect(run.costs[0].allocations[0]).toMatchObject({ projectId: "P2" });
    expect(run.costs[0].allocations[0].amount.toFixed(2)).toBe("20.00");
    expect(run.pullRequestIds).toEqual(["pr-1", "pr-2"]);
    expect(run.mergedPullRequestIds).toEqual(["pr-1"]);
    expect(run.reworkSignals).toEqual([{ kind: "DEFECT", url: "https://example.test/1" }]);
  });

  it("flags a truncated read and keeps the bounded newest runs", async () => {
    agentRun.findMany.mockResolvedValue(
      Array.from({ length: MAX_METRIC_RUNS + 1 }, (_, index) => ({
        id: `run-${index}`,
        outcome: "ACCEPTED",
        costs: [],
        pullRequests: [],
        signals: [],
      })),
    );
    const result = await readCoverageRuns("ws-1");
    expect(result.truncated).toBe(true);
    expect(result.runs).toHaveLength(MAX_METRIC_RUNS);
  });
});
