import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_METRIC_RUNS } from "./metrics";

type Row = Record<string, unknown>;

let runs: Row[] = [];
let links: Row[] = [];

const prisma = {
  agentRun: {
    findMany: vi.fn(
      async ({
        where,
        take,
      }: {
        where: { workspaceId: string };
        take: number;
        select?: Row;
      }) => runs.filter((row) => row.workspaceId === where.workspaceId).slice(0, take),
    ),
  },
  agentRunPullRequest: {
    findMany: vi.fn(async ({ where }: { where: { runId: { in: string[] } } }) =>
      links.filter((link) => where.runId.in.includes(link.runId as string)),
    ),
  },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { readAgentPerformance } = await import("./metrics.repository");

function runRow(id: string, overrides: Row = {}): Row {
  return {
    id,
    workspaceId: "ws-1",
    taskType: "IMPLEMENTATION",
    result: "SUCCEEDED",
    outcome: "ACCEPTED",
    startedAt: new Date("2026-12-01T09:00:00Z"),
    endedAt: new Date("2026-12-01T09:10:00Z"),
    retries: 0,
    agentVersion: { version: 1, agent: { id: "agent-1", name: "Revue" } },
    costs: [{ costEntry: { amount: "10.00", currency: "EUR" } }],
    signals: [{ url: "https://example.test/defect" }],
    ...overrides,
  };
}

function linkRow(runId: string): Row {
  return {
    runId,
    pullRequest: {
      id: "pr-1",
      repository: "acme/api",
      number: 12,
      title: "Ajoute l'export",
      url: "https://github.example/acme/api/pull/12",
      firstReviewAt: new Date("2026-12-01T10:00:00Z"),
      reviewsCount: 1,
      commitsCount: 1,
      reviews: [{ state: "CHANGES_REQUESTED" }],
      commits: [{ committedAt: new Date("2026-12-01T11:00:00Z") }],
    },
  };
}

beforeEach(() => {
  runs = [];
  links = [];
  vi.clearAllMocks();
});

describe("readAgentPerformance", () => {
  it("maps stored runs and links, scoped to the workspace", async () => {
    runs = [runRow("run-1"), runRow("run-2", { workspaceId: "ws-2" })];
    links = [linkRow("run-1"), linkRow("run-2")];

    const source = await readAgentPerformance("ws-1");

    expect(source.truncated).toBe(false);
    expect(source.runs).toEqual([
      expect.objectContaining({
        runId: "run-1",
        agentName: "Revue",
        version: 1,
        taskType: "IMPLEMENTATION",
        costs: [{ amount: "10.00", currency: "EUR" }],
        defectUrls: ["https://example.test/defect"],
      }),
    ]);
    expect(source.links).toEqual([
      expect.objectContaining({
        runId: "run-1",
        pullRequest: expect.objectContaining({ id: "pr-1", repository: "acme/api" }),
      }),
    ]);
    expect(prisma.agentRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1" }, take: MAX_METRIC_RUNS + 1 }),
    );
    expect(prisma.agentRunPullRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { runId: { in: ["run-1"] } } }),
    );
  });

  it("stops at the bound and reports the truncation", async () => {
    runs = Array.from({ length: MAX_METRIC_RUNS + 1 }, (_, index) => runRow(`run-${index}`));

    const source = await readAgentPerformance("ws-1");

    expect(source.truncated).toBe(true);
    expect(source.runs).toHaveLength(MAX_METRIC_RUNS);
  });

  it("selects neither the initiator nor any content", async () => {
    runs = [runRow("run-1")];

    await readAgentPerformance("ws-1");

    const select = prisma.agentRun.findMany.mock.calls[0][0].select;
    expect(select).not.toHaveProperty("initiator");
    expect(JSON.stringify(select)).not.toContain("content");
  });
});
