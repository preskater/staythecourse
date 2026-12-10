import { describe, expect, it } from "vitest";
import type { CiMinuteRateInput } from "./actions-costs";
import {
  buildEngineeringReport,
  classifyLedgerEntry,
  type EngineeringCiJob,
  type LedgerEntryInput,
} from "./engineering";

const monthKey = "2026-12";

const ciRate: CiMinuteRateInput = {
  connectionId: "connection-1",
  runnerClass: "UBUNTU",
  kind: "SHARED",
  amountPerMinute: "0.01",
  factor: 1,
  currency: "USD",
  effectiveFrom: new Date("2026-01-01T00:00:00Z"),
};

function job(overrides: Partial<EngineeringCiJob> = {}): EngineeringCiJob {
  return {
    connectionId: "connection-1",
    externalId: "job-1",
    runExternalId: "run-1",
    repository: "acme/api",
    name: "test",
    status: "completed",
    conclusion: "success",
    runnerLabels: [],
    runnerClass: "UBUNTU",
    runnerKind: "SHARED",
    runAttempt: 1,
    startedAt: new Date("2026-12-01T10:00:00Z"),
    completedAt: new Date("2026-12-01T10:01:01Z"),
    ...overrides,
  };
}

function ledger(overrides: Partial<LedgerEntryInput> = {}): LedgerEntryInput {
  return {
    id: "entry-1",
    amount: "10.00",
    currency: "EUR",
    tags: [],
    sourceProvider: null,
    importKey: null,
    ...overrides,
  };
}

const base = {
  monthKey,
  ledger: [],
  labour: null,
  ciJobs: [],
  ciRates: [ciRate],
  deployments: 0,
  acceptedRuns: [],
  reworkSignals: [],
  truncated: false,
};

describe("classifyLedgerEntry", () => {
  it("classifies one entry by priority: CI, AI, cloud, SaaS, unclassified", () => {
    expect(classifyLedgerEntry({ importKey: "ci-usage:x", sourceProvider: "openai", tags: ["cloud"] })).toBe("ci");
    expect(classifyLedgerEntry({ importKey: null, sourceProvider: "OPENAI", tags: ["cloud"] })).toBe("ai");
    expect(classifyLedgerEntry({ importKey: null, sourceProvider: null, tags: ["ai", "cloud"] })).toBe("ai");
    expect(classifyLedgerEntry({ importKey: null, sourceProvider: "acme", tags: ["cloud"] })).toBe("cloud");
    expect(classifyLedgerEntry({ importKey: null, sourceProvider: "acme", tags: ["saas"] })).toBe("saas");
    expect(classifyLedgerEntry({ importKey: null, sourceProvider: "acme", tags: [] })).toBe("unclassified");
  });
});

describe("buildEngineeringReport — ledger categories", () => {
  it("sums each category once per currency and reconciles with the total", () => {
    const report = buildEngineeringReport({
      ...base,
      ledger: [
        ledger({ id: "ai", amount: "10.00", sourceProvider: "openai" }),
        ledger({ id: "ci", amount: "20.00", importKey: "ci-usage:connection-1:2026-12-01:acme/api:derived:EUR" }),
        ledger({ id: "cloud", amount: "5.00", tags: ["cloud"] }),
        ledger({ id: "saas", amount: "3.00", tags: ["saas"] }),
        ledger({ id: "other", amount: "2.00" }),
      ],
      deployments: 2,
    });

    const [row] = report.currencies;
    expect(row.currency).toBe("EUR");
    expect(row.ai.value).toContain("10,00");
    expect(row.ci.value).toContain("20,00");
    expect(row.cloud.value).toContain("5,00");
    expect(row.saas.value).toContain("3,00");
    expect(row.unclassified.value).toContain("2,00");
    expect(row.total.value).toContain("40,00");
    expect(row.labour.state).toBe("hidden");
    expect(report.reconciliation[0]).toMatchObject({ state: "ok" });

    expect(report.deployments[0]).toMatchObject({ currency: "EUR", deployments: 2 });
    expect(report.deployments[0].perDeployment.value).toContain("10,00");
  });

  it("shows an empty bucket as no data, never as zero", () => {
    const report = buildEngineeringReport({ ...base, ledger: [ledger()] });
    expect(report.currencies[0].ai.state).toBe("no-data");
    expect(report.currencies[0].ai.value).toBeNull();
  });

  it("marks reconciliation partial when a read was truncated", () => {
    const report = buildEngineeringReport({ ...base, ledger: [ledger()], truncated: true });
    expect(report.reconciliation[0].state).toBe("partial");
  });
});

describe("buildEngineeringReport — labour", () => {
  it("prices minutes at the internal rate of the month and leaves unrated minutes unknown", () => {
    const report = buildEngineeringReport({
      ...base,
      labour: {
        entries: [
          { spentOn: new Date("2026-12-02T00:00:00Z"), minutes: 60 },
          { spentOn: new Date("2026-12-03T00:00:00Z"), minutes: 30 },
        ],
        rates: [{ year: 2026, month: 12, hourlyRate: "60.00", currency: "EUR" }],
      },
    });

    expect(report.labour?.rows[0]).toMatchObject({ currency: "EUR", minutes: 90 });
    expect(report.labour?.rows[0].amount.value).toContain("90,00");
    expect(report.labour?.unratedMinutes).toBe(0);
  });

  it("keeps minutes but leaves the amount unknown when the month has no rate", () => {
    const report = buildEngineeringReport({
      ...base,
      labour: {
        entries: [{ spentOn: new Date("2026-12-02T00:00:00Z"), minutes: 45 }],
        rates: [],
      },
    });

    expect(report.labour?.rows).toEqual([]);
    expect(report.labour?.unratedMinutes).toBe(45);
  });
});

describe("buildEngineeringReport — waste and rework", () => {
  it("counts a failed and rerun job once in the amount but in both counts", () => {
    const report = buildEngineeringReport({
      ...base,
      ciJobs: [
        job({ externalId: "failed", conclusion: "failed" }),
        job({ externalId: "rerun", runAttempt: 2, completedAt: new Date("2026-12-01T10:01:00Z") }),
        job({ externalId: "both", conclusion: "failed", runAttempt: 2 }),
      ],
    });

    expect(report.waste[0]).toMatchObject({
      currency: "USD",
      failedJobs: 2,
      rerunJobs: 2,
    });
    // 2 + 1 + 2 minutes × 0.01 = 0.05
    expect(report.waste[0].amount.value).toContain("0,05");
    expect(report.wasteUnknownRateJobs).toBe(0);
  });

  it("reports a job without a matching rate as unknown, never zero", () => {
    const report = buildEngineeringReport({
      ...base,
      ciRates: [],
      ciJobs: [job({ conclusion: "failed" })],
    });

    expect(report.waste).toEqual([]);
    expect(report.wasteUnknownRateJobs).toBe(1);
  });

  it("deduplicates rework signals and counts each run's cost once", () => {
    const report = buildEngineeringReport({
      ...base,
      reworkSignals: [
        { kind: "DEFECT", url: "https://example.test/1", runId: "run-1", runCosts: [{ amount: "5.00", currency: "EUR" }] },
        { kind: "DEFECT", url: "https://example.test/1", runId: "run-1", runCosts: [{ amount: "5.00", currency: "EUR" }] },
      ],
    });

    expect(report.reworkSignalCount).toBe(1);
    expect(report.rework[0]).toMatchObject({ currency: "EUR", signals: 1 });
    expect(report.rework[0].amount.value).toContain("5,00");
  });
});

describe("buildEngineeringReport — accepted tasks", () => {
  it("divides the linked cost by the accepted-run count", () => {
    const report = buildEngineeringReport({
      ...base,
      acceptedRuns: [
        { outcome: "ACCEPTED", costs: [{ amount: "10.00", currency: "EUR" }] },
        { outcome: "ACCEPTED", costs: [{ amount: "20.00", currency: "EUR" }] },
        { outcome: "PARTIAL", costs: [{ amount: "99.00", currency: "EUR" }] },
      ],
    });

    expect(report.acceptedTasks?.acceptedRuns).toBe(2);
    expect(report.acceptedTasks?.rows[0]).toMatchObject({ currency: "EUR", acceptedRuns: 2 });
    expect(report.acceptedTasks?.rows[0].total.value).toContain("30,00");
    expect(report.acceptedTasks?.rows[0].perAccepted.value).toContain("15,00");
  });

  it("keeps a count with no cost link as no data", () => {
    const report = buildEngineeringReport({
      ...base,
      acceptedRuns: [{ outcome: "ACCEPTED", costs: [] }],
    });

    expect(report.acceptedTasks?.acceptedRuns).toBe(1);
    expect(report.acceptedTasks?.rows).toEqual([]);
  });
});
