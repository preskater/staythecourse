import { describe, expect, it } from "vitest";
import {
  buildAgentPerformance,
  MIN_METRIC_SAMPLE,
  type AgentRunMetricInput,
  type PullRequestMetricInput,
} from "./metrics";

function run(overrides: Partial<AgentRunMetricInput> = {}): AgentRunMetricInput {
  return {
    runId: "run-1",
    agentId: "agent-1",
    agentName: "Revue",
    version: 1,
    taskType: "IMPLEMENTATION",
    result: "SUCCEEDED",
    outcome: "ACCEPTED",
    startedAt: new Date("2026-12-01T09:00:00Z"),
    endedAt: new Date("2026-12-01T09:10:00Z"),
    retries: 0,
    costs: [{ amount: "10.00", currency: "EUR" }],
    defectUrls: [],
    ...overrides,
  };
}

function pullRequest(overrides: Partial<PullRequestMetricInput> = {}): PullRequestMetricInput {
  return {
    id: "pr-1",
    repository: "acme/api",
    number: 12,
    title: "Ajoute l'export",
    url: "https://github.example/acme/api/pull/12",
    firstReviewAt: new Date("2026-12-01T10:00:00Z"),
    reviewsCount: 2,
    commitsCount: 2,
    reviews: [{ state: "CHANGES_REQUESTED" }, { state: "APPROVED" }],
    commits: [
      { committedAt: new Date("2026-12-01T09:30:00Z") },
      { committedAt: new Date("2026-12-01T11:00:00Z") },
    ],
    ...overrides,
  };
}

const build = (runs: AgentRunMetricInput[], links: { runId: string; pullRequest: PullRequestMetricInput }[] = []) =>
  buildAgentPerformance({ runs, links, truncated: false });

describe("empty and thin samples", () => {
  it("returns an empty report without inventing a figure", () => {
    const report = buildAgentPerformance({ runs: [], links: [], truncated: false });

    expect(report).toMatchObject({
      runCount: 0,
      classifiedRuns: 0,
      groupCount: 0,
      pullRequestCount: 0,
      truncated: false,
      groups: [],
      pullRequests: [],
      unattachedDefects: 0,
    });
  });

  it("withholds a rate and a median below the sample threshold", () => {
    const report = build([run()]);
    const group = report.groups[0];

    expect(group.success).toMatchObject({ state: "insufficient", value: null, sample: 1 });
    expect(group.acceptance).toMatchObject({ state: "insufficient", value: null, sample: 1 });
    expect(group.costPerSuccess[0]).toMatchObject({
      state: "insufficient",
      value: null,
      currency: "EUR",
      sample: 1,
    });
    expect(group.duration).toMatchObject({ state: "insufficient", value: null, sample: 1 });
    expect(group.retries).toMatchObject({ state: "insufficient", value: null, sample: 1 });
  });

  it("keeps unknown values visible instead of counting them as zero", () => {
    const report = build([
      run({ result: null, outcome: "UNKNOWN", costs: [], startedAt: null, retries: null }),
    ]);
    const group = report.groups[0];

    expect(group.success.state).toBe("no-data");
    expect(group.acceptance.state).toBe("no-data");
    expect(group.unknown).toEqual({ result: 1, outcome: 1, cost: 1, duration: 1, retries: 1 });
  });
});

describe("run-level metrics", () => {
  it("computes rates, medians and per-currency costs at the threshold", () => {
    const runs = [
      run({ runId: "1" }),
      run({ runId: "2" }),
      run({ runId: "3" }),
      run({ runId: "4" }),
      run({ runId: "5" }),
      run({
        runId: "6",
        result: "FAILED",
        outcome: "PARTIAL",
        costs: [{ amount: "20.00", currency: "EUR" }],
      }),
    ];
    const group = build(runs).groups[0];

    expect(group.runs).toBe(6);
    expect(group.success.state).toBe("ok");
    expect(group.success.value).toContain("83,3");
    expect(group.acceptance.state).toBe("ok");
    expect(group.acceptance.value).toContain("83,3");
    expect(group.costPerSuccess[0].state).toBe("ok");
    expect(group.costPerSuccess[0].value).toContain("10,00");
    expect(group.duration.value).toBe("10 min 00 s");
    expect(group.retries.value).toBe("0");
  });

  it("averages the two middle values for an even sample and keeps currencies apart", () => {
    const runs = [
      run({ runId: "1", costs: [{ amount: "10.00", currency: "EUR" }, { amount: "5.00", currency: "USD" }] }),
      run({ runId: "2", costs: [{ amount: "20.00", currency: "EUR" }] }),
      run({ runId: "3", costs: [{ amount: "30.00", currency: "EUR" }] }),
      run({ runId: "4", costs: [{ amount: "40.00", currency: "EUR" }] }),
      run({ runId: "5", costs: [{ amount: "50.00", currency: "EUR" }] }),
      run({ runId: "6", costs: [{ amount: "60.00", currency: "EUR" }] }),
    ];
    const costs = build(runs).groups[0].costPerSuccess;

    expect(costs.map((cost) => cost.currency)).toEqual(["EUR", "USD"]);
    expect(costs[0]).toMatchObject({ state: "ok", sample: 6 });
    expect(costs[0].value).toContain("35,00");
    expect(costs[1]).toMatchObject({ state: "insufficient", sample: 1 });
  });

  it("excludes an unknown outcome from acceptance and separates task classes", () => {
    const runs = [
      run({ runId: "1" }),
      run({ runId: "2", outcome: "UNKNOWN" }),
      run({ runId: "3", taskType: "REVIEW" }),
    ];
    const report = build(runs);
    const implementation = report.groups.find((group) => group.taskType === "IMPLEMENTATION")!;
    const review = report.groups.find((group) => group.taskType === "REVIEW")!;

    expect(implementation.acceptance.sample).toBe(1);
    expect(implementation.acceptance.state).toBe("insufficient");
    expect(implementation.unknown.outcome).toBe(1);
    expect(review.runs).toBe(1);
    expect(report.classifiedRuns).toBe(3);
    expect(MIN_METRIC_SAMPLE).toBe(5);
  });
});

describe("pull request metrics", () => {
  it("reports a pull request once, with every linked group and deduplicated defects", () => {
    const first = run({
      runId: "1",
      agentId: "agent-1",
      agentName: "A",
      taskType: "IMPLEMENTATION",
      defectUrls: ["defect-1", "defect-shared"],
    });
    const second = run({
      runId: "2",
      agentId: "agent-2",
      agentName: "B",
      version: 2,
      taskType: "REVIEW",
      defectUrls: ["defect-shared"],
    });
    const report = build(
      [first, second],
      [
        { runId: "1", pullRequest: pullRequest() },
        { runId: "2", pullRequest: pullRequest() },
      ],
    );

    expect(report.pullRequests).toHaveLength(1);
    expect(report.pullRequests[0].groups).toEqual(["A v1 · Implémentation", "B v2 · Revue"]);
    expect(report.pullRequests[0].reviewCycles.value).toBe("1");
    expect(report.pullRequests[0].reworkCommits.value).toBe("1");
    expect(report.pullRequests[0].defects.value).toBe("2");
    expect(report.unattachedDefects).toBe(0);
  });

  it("marks review cycles and rework unknown when a child list was truncated", () => {
    const report = build(
      [run({ runId: "1" })],
      [
        {
          runId: "1",
          pullRequest: pullRequest({
            reviewsCount: 3,
            commitsCount: 3,
            reviews: [{ state: "CHANGES_REQUESTED" }],
            commits: [],
          }),
        },
      ],
    );

    expect(report.pullRequests[0].reviewCycles).toMatchObject({ state: "insufficient", value: null });
    expect(report.pullRequests[0].reworkCommits).toMatchObject({ state: "insufficient", value: null });
  });

  it("reports rework as unknown without a first review, and counts unattached defects", () => {
    const report = build(
      [
        run({ runId: "1", defectUrls: ["defect-1"] }),
        run({ runId: "2", defectUrls: ["defect-2"] }),
      ],
      [
        {
          runId: "1",
          pullRequest: pullRequest({
            firstReviewAt: null,
            reviewsCount: 0,
            reviews: [],
            commits: [{ committedAt: new Date("2026-12-01T11:00:00Z") }],
          }),
        },
      ],
    );

    expect(report.pullRequests[0].reworkCommits.state).toBe("no-data");
    expect(report.pullRequests[0].reviewCycles.value).toBe("0");
    expect(report.unattachedDefects).toBe(1);
  });
});
