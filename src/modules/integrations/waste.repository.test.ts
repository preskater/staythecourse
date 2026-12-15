import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WASTE_AGENT_RUNS,
  MAX_WASTE_CI_JOBS,
  MAX_WASTE_CI_RUNS,
  MAX_WASTE_PULL_REQUESTS,
} from "./waste.repository";

/**
 * Waste reads (M17-04): workspace-scoped, bounded, and selecting no author,
 * initiator or content field; agents reads are skipped when the module is inactive.
 */
const agentRunFindMany = vi.fn();
const pullRequestFindMany = vi.fn();
const ciJobFindMany = vi.fn();
const ciRunFindMany = vi.fn();
const ciRateFindMany = vi.fn();

const prisma = {
  agentRun: { findMany: (...args: unknown[]) => agentRunFindMany(...args) },
  pullRequestSnapshot: { findMany: (...args: unknown[]) => pullRequestFindMany(...args) },
  ciJobSnapshot: { findMany: (...args: unknown[]) => ciJobFindMany(...args) },
  ciRunSnapshot: { findMany: (...args: unknown[]) => ciRunFindMany(...args) },
  ciMinuteRate: { findMany: (...args: unknown[]) => ciRateFindMany(...args) },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { readWasteInputs, readWasteReport } = await import("./waste.repository");

const MONTH = "2026-11";

beforeEach(() => {
  agentRunFindMany.mockReset().mockResolvedValue([]);
  pullRequestFindMany.mockReset().mockResolvedValue([]);
  ciJobFindMany.mockReset().mockResolvedValue([]);
  ciRunFindMany.mockReset().mockResolvedValue([]);
  ciRateFindMany.mockReset().mockResolvedValue([]);
});

describe("readWasteInputs", () => {
  it("reads workspace-scoped bounded rows without author, initiator or content fields", async () => {
    agentRunFindMany.mockResolvedValue([
      {
        result: "FAILED",
        outcome: "FAILED",
        createdAt: new Date("2026-11-10T10:00:00.000Z"),
        costs: [{ costEntry: { amount: "3.00", currency: "EUR" } }],
      },
    ]);
    pullRequestFindMany.mockResolvedValue([
      {
        provider: "GITHUB",
        providerUpdatedAt: new Date("2026-11-10T10:00:00.000Z"),
        firstReviewAt: new Date("2026-11-02T10:00:00.000Z"),
        reviewsCount: 1,
        commitsCount: 1,
        childrenTruncated: false,
        reviews: [{ state: "CHANGES_REQUESTED" }],
        commits: [{ committedAt: new Date("2026-11-03T10:00:00.000Z") }],
      },
    ]);

    const inputs = await readWasteInputs("ws-1", MONTH, { includeAgents: true });

    expect(inputs.agentRuns).toEqual([
      {
        result: "FAILED",
        outcome: "FAILED",
        createdAt: new Date("2026-11-10T10:00:00.000Z"),
        costs: [{ amount: "3.00", currency: "EUR" }],
      },
    ]);
    expect(inputs.pullRequests[0].reviews).toEqual([{ state: "CHANGES_REQUESTED" }]);
    expect(inputs.truncated).toEqual({
      agentRuns: false,
      pullRequests: false,
      ciRuns: false,
      ciJobs: false,
    });

    const agentCall = agentRunFindMany.mock.calls[0][0];
    expect(agentCall.where).toMatchObject({ workspaceId: "ws-1" });
    expect(agentCall.take).toBe(MAX_WASTE_AGENT_RUNS + 1);
    const prCall = pullRequestFindMany.mock.calls[0][0];
    expect(prCall.where).toMatchObject({
      connection: { workspaceId: "ws-1" },
      agentRuns: { some: {} },
    });
    expect(prCall.take).toBe(MAX_WASTE_PULL_REQUESTS + 1);
    expect(ciJobFindMany.mock.calls[0][0].where).toMatchObject({
      connection: { workspaceId: "ws-1" },
    });
    expect(ciJobFindMany.mock.calls[0][0].take).toBe(MAX_WASTE_CI_JOBS + 1);
    expect(ciRunFindMany.mock.calls[0][0].where).toEqual({
      connection: { workspaceId: "ws-1" },
    });
    expect(ciRunFindMany.mock.calls[0][0].take).toBe(MAX_WASTE_CI_RUNS + 1);
    expect(ciRateFindMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws-1" });

    const selected = JSON.stringify([
      agentCall.select,
      prCall.select,
      ciJobFindMany.mock.calls[0][0].select,
      ciRunFindMany.mock.calls[0][0].select,
    ]);
    expect(selected).not.toContain("authorLogin");
    expect(selected).not.toContain("initiator");
    expect(selected).not.toContain("title");
    expect(selected).not.toContain("content");
  });

  it("reports truncation when a bounded read is cut", async () => {
    ciJobFindMany.mockResolvedValue(
      Array.from({ length: MAX_WASTE_CI_JOBS + 1 }, () => ({
        connectionId: "c1",
        conclusion: "success",
        runAttempt: 1,
        runnerClass: "UBUNTU",
        runnerKind: "SHARED",
        startedAt: new Date("2026-11-10T10:00:00.000Z"),
        completedAt: new Date("2026-11-10T10:01:00.000Z"),
      })),
    );

    const inputs = await readWasteInputs("ws-1", MONTH, { includeAgents: false });

    expect(inputs.truncated.ciJobs).toBe(true);
    expect(inputs.ciJobs).toHaveLength(MAX_WASTE_CI_JOBS);
  });

  it("skips agent and pull-request reads when the agents module is inactive", async () => {
    const report = await readWasteReport("ws-1", MONTH, { includeAgents: false });

    expect(agentRunFindMany).not.toHaveBeenCalled();
    expect(pullRequestFindMany).not.toHaveBeenCalled();
    expect(report.agentsIncluded).toBe(false);
    expect(report.findings.map((finding) => finding.kind)).toEqual([
      "FLAKY_TESTS",
      "CI_RERUNS",
      "SUPERSEDED_PIPELINES",
    ]);
  });

  it("builds a report from stored rows", async () => {
    ciRunFindMany.mockResolvedValue([
      {
        connectionId: "c1",
        externalId: "a",
        repository: "acme/api",
        workflowName: "CI",
        branch: "main",
        conclusion: "cancelled",
        startedAt: new Date("2026-11-10T10:00:00.000Z"),
      },
      {
        connectionId: "c1",
        externalId: "b",
        repository: "acme/api",
        workflowName: "CI",
        branch: "main",
        conclusion: "success",
        startedAt: new Date("2026-11-10T11:00:00.000Z"),
      },
    ]);

    const report = await readWasteReport("ws-1", MONTH, { includeAgents: true });

    const superseded = report.findings.find(
      (finding) => finding.kind === "SUPERSEDED_PIPELINES",
    )!;
    expect(superseded.state).toBe("ok");
    expect(superseded.counts).toEqual({
      sourceCiRuns: 2,
      cancelledRuns: 1,
      supersededRuns: 1,
    });
    expect(report.periodLabel).toContain("2026");
  });
});
