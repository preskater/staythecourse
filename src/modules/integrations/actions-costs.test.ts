import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { ProjectMapping } from "@/modules/micro-business/mapping";
import {
  ciOperatingSystem,
  deriveActionsCosts,
  monthPeriodOf,
  reconcileActionsBilling,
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
    runAttempt: 1,
    startedAt: new Date("2026-12-01T10:00:00Z"),
    completedAt: new Date("2026-12-01T10:01:01Z"),
    ...overrides,
  };
}

const rates: CiMinuteRateInput[] = [
  { os: "UBUNTU", amountPerMinute: "0.008", currency: "USD", effectiveFrom: new Date("2026-01-01T00:00:00Z") },
  { os: "WINDOWS", amountPerMinute: "0.016", currency: "USD", effectiveFrom: new Date("2026-01-01T00:00:00Z") },
  { os: "MACOS", amountPerMinute: "0.08", currency: "USD", effectiveFrom: new Date("2026-01-01T00:00:00Z") },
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

describe("deriveActionsCosts", () => {
  it("rounds each job up to the minute, applies the OS factor and aggregates per repository", () => {
    const derivation = deriveActionsCosts({
      connectionId: "connection-1",
      jobs: [
        job({ externalId: "linux" }),
        job({ externalId: "windows", runnerLabels: ["windows-latest"] }),
        job({
          externalId: "macos",
          runnerLabels: ["macos-14"],
          completedAt: new Date("2026-12-01T10:00:30Z"),
        }),
        job({ externalId: "unknown-os", runnerLabels: ["self-hosted"] }),
      ],
      rates,
      mappings: [repositoryMapping],
      periodStart: period.start,
      periodEnd: period.end,
    });

    // 2 Linux + 4 Windows (2 × factor) + 10 macOS (1 × factor) = 16 billable minutes.
    expect(derivation.billableMinutes).toBe(16);
    expect(derivation.unknownJobs).toBe(1);
    expect(derivation.entries).toHaveLength(1);
    expect(derivation.entries[0]).toMatchObject({
      repository: "acme/api",
      projectId: "project-1",
      currency: "USD",
      importKey: "actions-usage:connection-1:2026-12-01:acme/api:USD",
      billableMinutes: 16,
    });
    expect(derivation.entries[0].amount.toFixed(2)).toBe("0.88");
  });

  it("keeps usage when no rate matches and never invents an amount", () => {
    const derivation = deriveActionsCosts({
      connectionId: "connection-1",
      jobs: [job({ runnerLabels: ["windows-latest"] })],
      rates: [rates[0]],
      mappings: [],
      periodStart: period.start,
      periodEnd: period.end,
    });

    expect(derivation.billableMinutes).toBe(4);
    expect(derivation.entries).toEqual([]);
  });

  it("leaves usage unallocated when only a non-repository mapping could match", () => {
    const branchMapping: ProjectMapping = { ...repositoryMapping, selector: "BRANCH", value: "main" };
    const derivation = deriveActionsCosts({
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
    const derivation = deriveActionsCosts({
      connectionId: "connection-1",
      jobs: [job()],
      rates: [
        ...rates,
        { os: "UBUNTU", amountPerMinute: "0.01", currency: "USD", effectiveFrom: new Date("2026-12-01T00:00:00Z") },
      ],
      mappings: [],
      periodStart: period.start,
      periodEnd: period.end,
    });

    expect(derivation.entries[0].amount.toFixed(2)).toBe("0.02");
    expect(new Decimal(derivation.entries[0].amount).toString()).toBe("0.02");
  });
});

describe("reconcileActionsBilling", () => {
  it("reconciles equal minutes and reports a positive gap without forcing it to zero", () => {
    expect(reconcileActionsBilling(billing(), 16)).toEqual({ state: "reconciled", differenceMinutes: 0 });
    expect(reconcileActionsBilling(billing(), 10)).toEqual({ state: "gap", differenceMinutes: 6 });
  });

  it("distinguishes missing, unauthorised, error and empty derived data", () => {
    expect(reconcileActionsBilling(null, 16).state).toBe("no-billing");
    expect(reconcileActionsBilling(billing({ state: "NOT_AUTHORISED" }), 16).state).toBe("not-authorised");
    expect(reconcileActionsBilling(billing({ state: "ERROR" }), 16).state).toBe("error");
    expect(reconcileActionsBilling(billing(), 0).state).toBe("no-derived");
    expect(reconcileActionsBilling(billing({ paidMinutesUsed: null, totalMinutesUsed: null }), 16).state).toBe(
      "no-billing",
    );
  });
});
