import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  buildWasteReport,
  type WasteCiJobInput,
  type WasteCiRunInput,
  type WastePullRequestInput,
  type WasteTruncated,
} from "./waste";
import type { CiMinuteRateInput } from "./actions-costs";

/**
 * Waste findings (M17-04): per-rule detection, reconciliation with source rows, sparse
 * data, truncation and the explicit not-measurable flaky finding. Fictitious data only.
 */

const MONTH = "2026-11";
const IN_MONTH = new Date("2026-11-10T10:00:00.000Z");
const OUTSIDE = new Date("2026-12-01T00:00:00.000Z");
const NOT_TRUNCATED: WasteTruncated = {
  agentRuns: false,
  pullRequests: false,
  ciRuns: false,
  ciJobs: false,
};

function build(
  input: Partial<Parameters<typeof buildWasteReport>[0]> = {},
) {
  return buildWasteReport({
    monthKey: MONTH,
    agentRuns: [],
    pullRequests: [],
    ciRuns: [],
    ciJobs: [],
    ciRates: [],
    truncated: NOT_TRUNCATED,
    ...input,
  });
}

function finding(report: ReturnType<typeof build>, kind: string) {
  return report.findings.find((entry) => entry.kind === kind)!;
}

const RATE: CiMinuteRateInput = {
  connectionId: "c1",
  runnerClass: "UBUNTU",
  kind: "SHARED",
  amountPerMinute: new Decimal("0.01"),
  factor: 1,
  currency: "EUR",
  effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
};

function job(overrides: Partial<WasteCiJobInput> = {}): WasteCiJobInput {
  return {
    connectionId: "c1",
    conclusion: "success",
    runAttempt: 2,
    runnerClass: "UBUNTU",
    runnerKind: "SHARED",
    startedAt: new Date("2026-11-10T10:00:00.000Z"),
    completedAt: new Date("2026-11-10T10:01:01.000Z"),
    ...overrides,
  };
}

function ciRun(overrides: Partial<WasteCiRunInput> = {}): WasteCiRunInput {
  return {
    connectionId: "c1",
    externalId: "run-1",
    repository: "acme/api",
    workflowName: "CI",
    branch: "main",
    conclusion: "success",
    startedAt: new Date("2026-11-10T10:00:00.000Z"),
    ...overrides,
  };
}

function pr(overrides: Partial<WastePullRequestInput> = {}): WastePullRequestInput {
  return {
    provider: "GITHUB",
    providerUpdatedAt: IN_MONTH,
    firstReviewAt: new Date("2026-11-02T10:00:00.000Z"),
    reviewsCount: 0,
    commitsCount: 0,
    childrenTruncated: false,
    reviews: [],
    commits: [],
    ...overrides,
  };
}

describe("agent waste findings", () => {
  it("detects failed runs and abandoned work independently and reconciles their costs", () => {
    const report = build({
      agentRuns: [
        {
          result: "FAILED",
          outcome: "FAILED",
          createdAt: IN_MONTH,
          costs: [
            { amount: "3.00", currency: "EUR" },
            { amount: "1.00", currency: "USD" },
          ],
        },
        { result: "SUCCEEDED", outcome: "CANCELLED", createdAt: IN_MONTH, costs: [{ amount: "2.00", currency: "EUR" }] },
        { result: "CANCELLED", outcome: "SUPERSEDED", createdAt: IN_MONTH, costs: [] },
        { result: "FAILED", outcome: "CANCELLED", createdAt: IN_MONTH, costs: [{ amount: "4.00", currency: "EUR" }] },
        { result: null, outcome: "UNKNOWN", createdAt: IN_MONTH, costs: [] },
        { result: "FAILED", outcome: "FAILED", createdAt: OUTSIDE, costs: [{ amount: "99.00", currency: "EUR" }] },
      ],
    });

    const failed = finding(report, "FAILED_AGENT_RUNS");
    expect(failed.state).toBe("ok");
    expect(failed.window).toEqual({
      monthKey: MONTH,
      from: "2026-11-01",
      toExclusive: "2026-12-01",
    });
    expect(failed.counts).toEqual({
      sourceRuns: 5,
      failedRuns: 2,
      runsWithCost: 2,
      runsWithoutCost: 0,
    });
    expect(failed.amounts).toEqual([
      { currency: "EUR", amount: "7.00" },
      { currency: "USD", amount: "1.00" },
    ]);
    expect(failed.rule).toContain("FAILED");

    const abandoned = finding(report, "ABANDONED_WORK");
    expect(abandoned.state).toBe("ok");
    expect(abandoned.counts).toEqual({
      sourceRuns: 5,
      abandonedRuns: 3,
      runsWithCost: 2,
      runsWithoutCost: 1,
    });
    expect(abandoned.amounts).toEqual([{ currency: "EUR", amount: "6.00" }]);
    expect(abandoned.rule).toContain("CANCELLED");
  });

  it("reports no-data without source runs and partial on a truncated agent read", () => {
    const empty = build();
    expect(finding(empty, "FAILED_AGENT_RUNS").state).toBe("no-data");
    expect(finding(empty, "ABANDONED_WORK").state).toBe("no-data");

    const truncated = build({
      truncated: { ...NOT_TRUNCATED, agentRuns: true },
    });
    expect(finding(truncated, "FAILED_AGENT_RUNS").state).toBe("partial");
    expect(truncated.truncated).toBe(true);
  });

  it("omits agent-based findings when the agents module is inactive", () => {
    const report = build({ includeAgents: false });
    expect(report.agentsIncluded).toBe(false);
    expect(report.findings.map((entry) => entry.kind)).toEqual([
      "FLAKY_TESTS",
      "CI_RERUNS",
      "SUPERSEDED_PIPELINES",
    ]);
  });
});

describe("repeated review finding", () => {
  const review = (state: string) => ({ state });

  it("counts repeated review cycles, rework commits and reports truncated children", () => {
    const report = build({
      pullRequests: [
        // Three CHANGES_REQUESTED cycles, two commits after the first review.
        pr({
          reviewsCount: 3,
          reviews: [
            review("CHANGES_REQUESTED"),
            review("CHANGES_REQUESTED"),
            review("CHANGES_REQUESTED"),
          ],
          commitsCount: 3,
          commits: [
            { committedAt: new Date("2026-11-01T10:00:00.000Z") },
            { committedAt: new Date("2026-11-03T10:00:00.000Z") },
            { committedAt: new Date("2026-11-04T10:00:00.000Z") },
          ],
        }),
        // One cycle only: not repeated.
        pr({
          reviewsCount: 1,
          reviews: [review("CHANGES_REQUESTED")],
          commitsCount: 0,
          commits: [],
        }),
        // Truncated review list: cannot classify.
        pr({ reviewsCount: 5, reviews: [review("CHANGES_REQUESTED"), review("APPROVED")] }),
        // Repeated but commits truncated: rework unknown.
        pr({
          reviewsCount: 2,
          reviews: [review("CHANGES_REQUESTED"), review("CHANGES_REQUESTED")],
          commitsCount: 4,
          commits: [{ committedAt: new Date("2026-11-03T10:00:00.000Z") }],
        }),
        // GitLab: approvals only, never CHANGES_REQUESTED.
        pr({
          provider: "GITLAB",
          reviewsCount: 2,
          reviews: [review("APPROVED"), review("APPROVED")],
        }),
        // Outside the month is ignored.
        pr({ providerUpdatedAt: OUTSIDE }),
      ],
    });

    const repeated = finding(report, "REPEATED_REVIEW");
    expect(repeated.state).toBe("partial");
    expect(repeated.counts).toEqual({
      sourcePrs: 5,
      repeatedPrs: 2,
      truncatedPrs: 1,
      reviewCycles: 5,
      extraCycles: 3,
      reworkCommits: 2,
    });
    expect(repeated.unknown).toEqual({ reworkUnknownPrs: 1 });
    expect(repeated.rule).toContain("CHANGES_REQUESTED");
    expect(repeated.note).toContain("GitLab");
  });

  it("is no-data without linked pull requests and ok when all lists are complete", () => {
    expect(finding(build(), "REPEATED_REVIEW").state).toBe("no-data");

    const ok = build({
      pullRequests: [
        pr({
          reviewsCount: 2,
          reviews: [review("CHANGES_REQUESTED"), review("CHANGES_REQUESTED")],
          commitsCount: 1,
          commits: [{ committedAt: new Date("2026-11-03T10:00:00.000Z") }],
        }),
      ],
    });
    expect(finding(ok, "REPEATED_REVIEW").state).toBe("ok");
    expect(finding(ok, "REPEATED_REVIEW").counts.reworkCommits).toBe(1);
  });
});

describe("flaky tests finding", () => {
  it("is explicitly not measurable and invents no count", () => {
    const flaky = finding(build(), "FLAKY_TESTS");

    expect(flaky.state).toBe("not-measurable");
    expect(flaky.counts).toEqual({});
    expect(flaky.amounts).toEqual([]);
    expect(flaky.note).toContain("aucun résultat de test");
    expect(flaky.window.monthKey).toBe(MONTH);
  });
});

describe("CI reruns finding", () => {
  it("counts rerun jobs, applies the latest effective rate and partitions unknown costs", () => {
    const report = build({
      ciJobs: [
        // 61 seconds → 2 billable minutes; latest rate 0.02 × factor 2 = 0.08.
        job(),
        // Known duration, no matching rate.
        job({ runnerClass: "MACOS" }),
        // Missing completion → unknown duration.
        job({ completedAt: null }),
        // First attempt: not a rerun.
        job({ runAttempt: 1 }),
        // Rate on another connection does not apply.
        job({ connectionId: "c2" }),
        // Outside the month is ignored.
        job({ startedAt: new Date("2026-12-02T10:00:00.000Z") }),
      ],
      ciRates: [
        RATE,
        {
          ...RATE,
          amountPerMinute: new Decimal("0.02"),
          factor: 2,
          effectiveFrom: new Date("2026-10-01T00:00:00.000Z"),
        },
        {
          ...RATE,
          connectionId: "c2",
          runnerClass: "WINDOWS",
          amountPerMinute: new Decimal("9.99"),
        },
      ],
    });

    const reruns = finding(report, "CI_RERUNS");
    expect(reruns.state).toBe("ok");
    expect(reruns.counts).toEqual({
      sourceJobs: 5,
      rerunJobs: 4,
      costedJobs: 1,
    });
    expect(reruns.unknown).toEqual({
      unknownDurationJobs: 1,
      unknownRateJobs: 2,
    });
    expect(reruns.amounts).toEqual([{ currency: "EUR", amount: "0.08" }]);
    // Reconciliation: every rerun job is either costed or unknown exactly once.
    expect(
      reruns.counts.costedJobs +
        reruns.unknown.unknownDurationJobs +
        reruns.unknown.unknownRateJobs,
    ).toBe(reruns.counts.rerunJobs);
  });

  it("is no-data without source jobs and partial on a truncated job read", () => {
    expect(finding(build(), "CI_RERUNS").state).toBe("no-data");
    expect(
      finding(
        build({ truncated: { ...NOT_TRUNCATED, ciJobs: true } }),
        "CI_RERUNS",
      ).state,
    ).toBe("partial");
  });
});

describe("superseded pipelines finding", () => {
  it("matches a cancelled run followed by a later run of the same connection, repository, workflow and branch", () => {
    const report = build({
      ciRuns: [
        ciRun({
          externalId: "superseded-main",
          conclusion: "cancelled",
          startedAt: new Date("2026-11-05T10:00:00.000Z"),
        }),
        ciRun({
          externalId: "later-main",
          conclusion: "failure",
          startedAt: new Date("2026-11-05T11:00:00.000Z"),
        }),
        ciRun({
          externalId: "cancelled-dev",
          conclusion: "canceled",
          branch: "dev",
          startedAt: new Date("2026-11-06T10:00:00.000Z"),
        }),
        // Later on another connection and another workflow: not a same-pipeline later run.
        ciRun({
          externalId: "other-connection",
          connectionId: "c2",
          branch: "dev",
          startedAt: new Date("2026-11-09T10:00:00.000Z"),
        }),
        ciRun({
          externalId: "other-workflow",
          workflowName: "Deploy",
          branch: "dev",
          startedAt: new Date("2026-11-09T11:00:00.000Z"),
        }),
        // Cancelled with a later run outside the month still stored.
        ciRun({
          externalId: "cancelled-repo-b",
          repository: "acme/web",
          conclusion: "canceled",
          startedAt: new Date("2026-11-20T10:00:00.000Z"),
        }),
        ciRun({
          externalId: "later-repo-b",
          repository: "acme/web",
          startedAt: new Date("2026-12-02T10:00:00.000Z"),
        }),
        // Running and outside-month cancelled runs are ignored.
        ciRun({ externalId: "running", conclusion: null }),
        ciRun({
          externalId: "outside",
          conclusion: "cancelled",
          startedAt: new Date("2026-12-03T10:00:00.000Z"),
        }),
      ],
    });

    const superseded = finding(report, "SUPERSEDED_PIPELINES");
    expect(superseded.state).toBe("ok");
    expect(superseded.counts).toEqual({
      sourceCiRuns: 7,
      cancelledRuns: 3,
      supersededRuns: 2,
    });
    expect(superseded.unknown).toEqual({ cancelledWithoutLaterRun: 1 });
    expect(superseded.amounts).toEqual([]);
  });

  it("is no-data without source runs and partial on a truncated run read", () => {
    expect(finding(build(), "SUPERSEDED_PIPELINES").state).toBe("no-data");
    expect(
      finding(
        build({ truncated: { ...NOT_TRUNCATED, ciRuns: true } }),
        "SUPERSEDED_PIPELINES",
      ).state,
    ).toBe("partial");
  });
});
