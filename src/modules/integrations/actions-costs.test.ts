import { describe, expect, it } from "vitest";
import type { ProjectMapping } from "@/modules/micro-business/mapping";
import {
  ciOperatingSystem,
  deriveCiCosts,
  monthPeriodOf,
  reconcileCiUsage,
  type CiMinuteRateInput,
} from "./actions-costs";
import type { ProviderActionsBilling, ProviderCiJob } from "./domain";

function job(overrides: Partial<ProviderCiJob> = {}): ProviderCiJob {
  return {
    externalId: "job-1",
    runExternalId: "run-1",
    repository: "acme/api",
    name: "test",
    status: "completed",
    conclusion: "success",
    runnerLabels: ["ubuntu-latest"],
    runnerClass: "UBUNTU",
    runnerKind: "SHARED",
    runAttempt: 1,
    startedAt: new Date("2026-12-01T10:00:00Z"),
    completedAt: new Date("2026-12-01T10:01:01Z"),
    ...overrides,
  };
}

const rates: CiMinuteRateInput[] = [
  {
    runnerClass: "UBUNTU",
    kind: "SHARED",
    amountPerMinute: "0.008",
    factor: 1,
    currency: "USD",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  },
  {
    runnerClass: "WINDOWS",
    kind: "SHARED",
    amountPerMinute: "0.016",
    factor: 2,
    currency: "USD",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  },
  {
    runnerClass: "MACOS",
    kind: "SHARED",
    amountPerMinute: "0.08",
    factor: 10,
    currency: "USD",
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
  },
];

const period = monthPeriodOf(new Date("2026-12-15T12:00:00Z"));

const repositoryMapping: ProjectMapping = {
  id: "mapping-1",
  projectId: "project-1",
  repository: "acme/api",
  selector: "REPOSITORY",
  value: "",
};

function billing(overrides: Partial<ProviderActionsBilling> = {}): ProviderActionsBilling {
  return {
    periodStart: period.start,
    periodEnd: period.end,
    state: "OK",
    totalMinutesUsed: 16,
    includedMinutes: 0,
    paidMinutesUsed: 16,
    minutesBreakdown: { UBUNTU: 2 },
    spendingLimitMinutes: null,
    currency: "USD",
    ...overrides,
  };
}

describe("ciOperatingSystem", () => {
  it("recognises the three hosted OSes and ignores self-hosted-only labels", () => {
    expect(ciOperatingSystem(["ubuntu-latest"])).toBe("UBUNTU");
    expect(ciOperatingSystem(["linux"])).toBe("UBUNTU");
    expect(ciOperatingSystem(["windows-latest"])).toBe("WINDOWS");
    expect(ciOperatingSystem(["macos-14"])).toBe("MACOS");
    expect(ciOperatingSystem(["self-hosted", "x64"])).toBeNull();
  });
});

describe("deriveCiCosts", () => {
  it("applies each configured factor, aggregates per repository and maps the project", () => {
    const derivation = deriveCiCosts({
      provider: "GITHUB",
      connectionId: "connection-1",
      jobs: [
        job({ externalId: "linux" }),
        job({ externalId: "windows", runnerClass: "WINDOWS", runnerLabels: ["windows-latest"] }),
        job({
          externalId: "macos",
          runnerClass: "MACOS",
          runnerLabels: ["macos-14"],
          completedAt: new Date("2026-12-01T10:00:30Z"),
        }),
        job({ externalId: "unknown-runner", runnerClass: null, runnerKind: null }),
      ],
      rates,
      mappings: [repositoryMapping],
      periodStart: period.start,
      periodEnd: period.end,
    });

    // 2 Linux + 4 Windows (2 × factor) + 10 macOS (1 × factor) = 16 billable minutes.
    expect(derivation.billableMinutes).toBe(16);
    expect(derivation.unknownJobs).toBe(1);
    expect(derivation.unknownRateJobs).toBe(0);
    expect(derivation.entries).toHaveLength(1);
    expect(derivation.entries[0]).toMatchObject({
      provider: "GITHUB",
      repository: "acme/api",
      projectId: "project-1",
      currency: "USD",
      actuality: "derived",
      importKey: "ci-usage:GITHUB:connection-1:2026-12-01:acme/api:derived:USD",
      billableMinutes: 16,
    });
    expect(derivation.entries[0].amount.toFixed(2)).toBe("0.88");
  });

  it("labels a self-hosted cost as estimated and keeps it apart from shared costs", () => {
    const derivation = deriveCiCosts({
      provider: "GITLAB",
      connectionId: "connection-2",
      jobs: [
        job({ externalId: "shared", runnerClass: "shared", runnerKind: "SHARED" }),
        job({ externalId: "self", runnerClass: "build-runner", runnerKind: "SELF_HOSTED" }),
      ],
      rates: [
        {
          runnerClass: "shared",
          kind: "SHARED",
          amountPerMinute: "0.01",
          factor: 1,
          currency: "USD",
          effectiveFrom: new Date("2026-01-01T00:00:00Z"),
        },
        {
          runnerClass: "build-runner",
          kind: "SELF_HOSTED",
          amountPerMinute: "0.02",
          factor: 1,
          currency: "USD",
          effectiveFrom: new Date("2026-01-01T00:00:00Z"),
        },
      ],
      mappings: [],
      periodStart: period.start,
      periodEnd: period.end,
    });

    expect(derivation.entries).toHaveLength(2);
    expect(derivation.entries.map((entry) => [entry.actuality, entry.amount.toFixed(2)])).toEqual([
      ["derived", "0.02"],
      ["estimated", "0.04"],
    ]);
    expect(derivation.entries[1].importKey).toContain(":estimated:");
  });

  it("keeps usage when no rate matches and never invents an amount", () => {
    const derivation = deriveCiCosts({
      provider: "GITLAB",
      connectionId: "connection-1",
      jobs: [job({ runnerClass: "shared", runnerKind: "SHARED" })],
      rates: [],
      mappings: [],
      periodStart: period.start,
      periodEnd: period.end,
    });

    expect(derivation.billableMinutes).toBe(2);
    expect(derivation.unknownRateJobs).toBe(1);
    expect(derivation.entries).toEqual([]);
  });

  it("leaves usage unallocated when only a non-repository mapping could match", () => {
    const branchMapping: ProjectMapping = { ...repositoryMapping, selector: "BRANCH", value: "main" };
    const derivation = deriveCiCosts({
      provider: "GITHUB",
      connectionId: "connection-1",
      jobs: [job()],
      rates,
      mappings: [branchMapping],
      periodStart: period.start,
      periodEnd: period.end,
    });

    expect(derivation.entries[0].projectId).toBeNull();
  });

  it("uses the latest rate effective by the period end", () => {
    const derivation = deriveCiCosts({
      provider: "GITHUB",
      connectionId: "connection-1",
      jobs: [job()],
      rates: [
        ...rates,
        {
          runnerClass: "UBUNTU",
          kind: "SHARED",
          amountPerMinute: "0.01",
          factor: 1,
          currency: "USD",
          effectiveFrom: new Date("2026-12-01T00:00:00Z"),
        },
      ],
      mappings: [],
      periodStart: period.start,
      periodEnd: period.end,
    });

    expect(derivation.entries[0].amount.toFixed(2)).toBe("0.02");
  });
});

describe("reconcileCiUsage", () => {
  it("reconciles equal minutes and reports a positive gap without forcing it to zero", () => {
    expect(reconcileCiUsage(billing(), 16)).toEqual({ state: "reconciled", differenceMinutes: 0 });
    expect(reconcileCiUsage(billing(), 10)).toEqual({ state: "gap", differenceMinutes: 6 });
  });

  it("distinguishes missing, unauthorised, error and empty derived data", () => {
    expect(reconcileCiUsage(null, 16).state).toBe("no-billing");
    expect(reconcileCiUsage(billing({ state: "NOT_AUTHORISED" }), 16).state).toBe("not-authorised");
    expect(reconcileCiUsage(billing({ state: "ERROR" }), 16).state).toBe("error");
    expect(reconcileCiUsage(billing(), 0).state).toBe("no-derived");
    expect(reconcileCiUsage(billing({ paidMinutesUsed: null, totalMinutesUsed: null }), 16).state).toBe(
      "no-billing",
    );
  });
});
