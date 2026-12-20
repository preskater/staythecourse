import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import {
  AGENT_COST_COVERAGE_FORMULAS,
  calculateAgentCostCoverage,
  type CoverageCostEntry,
  type CoverageInputs,
  type CoverageRunInput,
} from "./coverage";
import type { RevenueDocumentInput } from "@/modules/profitability/rules";

const d = parseDateOnly;
const AS_OF = d("2026-06-30");

function costEntry(
  id: string,
  amount: string,
  projectId: string | null,
  allocations: [string | null, string][] = [],
  currency = "EUR",
): CoverageCostEntry {
  return {
    id,
    amount: new Decimal(amount),
    currency,
    periodStart: d("2026-05-01"),
    projectId,
    allocations: allocations.map(([target, value]) => ({
      projectId: target,
      amount: new Decimal(value),
    })),
  };
}

function run(id: string, extra: Partial<CoverageRunInput> = {}): CoverageRunInput {
  return {
    runId: id,
    outcome: "ACCEPTED",
    costs: [],
    pullRequestIds: [],
    mergedPullRequestIds: [],
    reworkSignals: [],
    ...extra,
  };
}

function invoice(projectId: string, amount: string, issuedOn: string, extra: Partial<RevenueDocumentInput> = {}): RevenueDocumentInput {
  return {
    projectId,
    currency: "EUR",
    kind: "INVOICE",
    amount: new Decimal(amount),
    issuedOn: d(issuedOn),
    recognizedOn: null,
    recognizedAmount: null,
    ...extra,
  };
}

/**
 * Golden coverage scenario: five projects (enough for the sample threshold), one
 * cost entry linked to two runs (counted once), allocations and an unallocated share,
 * a credit note, a future recognition snapshot and a USD entry kept apart.
 */
const coverageInputs: CoverageInputs = {
  runs: [
    run("R1", {
      costs: [costEntry("E1", "200.00", "P1"), costEntry("E2", "300.00", null, [["P1", "100.00"], ["P2", "100.00"]]), costEntry("E4", "60.00", "P3")],
    }),
    run("R2", {
      costs: [costEntry("E1", "200.00", "P1"), costEntry("E3", "50.00", "P2", [["P1", "10.00"]]), costEntry("E5", "40.00", "P4")],
    }),
    run("R3", {
      costs: [
        costEntry("E6", "50.00", "P5"),
        costEntry("E8", "30.00", null),
        costEntry("EU", "100.00", "P1", [], "USD"),
      ],
    }),
    run("R4"),
    run("R5"),
  ],
  revenue: {
    projects: [
      { id: "P1", name: "Alpha" },
      { id: "P2", name: "Beta" },
      { id: "P3", name: "Gamma" },
      { id: "P4", name: "Delta" },
      { id: "P5", name: "Epsilon" },
    ],
    revenueDocuments: [
      invoice("P1", "1000.00", "2026-05-01"),
      { ...invoice("P1", "100.00", "2026-06-05"), kind: "CREDIT_NOTE" },
      invoice("P2", "500.00", "2026-05-02"),
      // Future recognition snapshot: not recognised yet.
      invoice("P4", "300.00", "2026-06-01", {
        recognizedOn: d("2026-07-05"),
        recognizedAmount: new Decimal("250.00"),
      }),
      // Issued after the as-of day: ignored.
      invoice("P5", "999.00", "2026-07-02"),
      invoice("P5", "100.00", "2026-06-10"),
      invoice("P1", "200.00", "2026-05-03", { currency: "USD" }),
    ],
  },
};

describe("calculateAgentCostCoverage — coverage (rules v1)", () => {
  const report = calculateAgentCostCoverage(coverageInputs, AS_OF);

  it("computes recognised revenue over attributed agent cost per currency, each entry once", () => {
    // EUR recognised: P1 1000 - 100 = 900, P2 500, P5 100; P4 snapshot is in the future.
    // Agent cost (distinct entries, v1 attribution): P1 200 + 100 + 10 = 310;
    // P2 100 + 40 = 140; P3 60; P4 40; P5 50; unallocated 100 + 30 = 130.
    // Coverage = (900 + 500 + 0 + 0 + 100) / (310 + 140 + 60 + 40 + 50) = 1500 / 600 = 2.5.
    expect(report.revenueAvailable).toBe(true);
    expect(report.coverage.map((row) => row.currency)).toEqual(["EUR", "USD"]);
    const eur = report.coverage.find((row) => row.currency === "EUR")!;
    expect(eur.revenue.toFixed(2)).toBe("1500.00");
    expect(eur.agentCost.toFixed(2)).toBe("600.00");
    expect(eur.sample).toBe(5);
    expect(eur.state).toBe("ok");
    expect(eur.coverage?.toFixed(2)).toBe("2.50");
  });

  it("lists the per-project drill-down with its own revenue, agent cost and ratio", () => {
    const eur = report.coverage.find((row) => row.currency === "EUR")!;
    expect(eur.projects.map((row) => [row.projectName, row.revenue.toFixed(2), row.agentCost.toFixed(2)])).toEqual([
      ["Alpha", "900.00", "310.00"],
      ["Beta", "500.00", "140.00"],
      ["Delta", "0.00", "40.00"],
      ["Epsilon", "100.00", "50.00"],
      ["Gamma", "0.00", "60.00"],
    ]);
    expect(eur.projects.find((row) => row.projectName === "Alpha")?.coverage?.toFixed(2)).toBe("2.90");
    expect(eur.projects.find((row) => row.projectName === "Beta")?.coverage?.toFixed(2)).toBe("3.57");
    expect(eur.projects.find((row) => row.projectName === "Epsilon")?.coverage?.toFixed(2)).toBe("2.00");
    // A project with no revenue has a genuine zero ratio, not a missing value.
    expect(eur.projects.find((row) => row.projectName === "Gamma")?.coverage?.toFixed(2)).toBe("0.00");
  });

  it("reports the unallocated share of distinct entries outside the ratio", () => {
    const eur = report.spend.find((row) => row.currency === "EUR")!;
    expect(eur.attributedCost.toFixed(2)).toBe("600.00");
    expect(eur.unattributedCost.toFixed(2)).toBe("130.00");
    expect(eur.attributedCost.plus(eur.unattributedCost).toFixed(2)).toBe("730.00");
  });

  it("keeps currencies apart and withholds a currency whose sample is too small", () => {
    const usd = report.coverage.find((row) => row.currency === "USD")!;
    expect(usd.revenue.toFixed(2)).toBe("200.00");
    expect(usd.agentCost.toFixed(2)).toBe("100.00");
    expect(usd.sample).toBe(1);
    expect(usd.state).toBe("insufficient");
    expect(usd.coverage).toBeNull();
    expect(usd.projects[0].coverage).toBeNull();
  });

  it("withholds the ratio below MIN_METRIC_SAMPLE projects", () => {
    const small = calculateAgentCostCoverage(
      {
        runs: [run("R1", { costs: [costEntry("E1", "100.00", "P1")] }), run("R2", { costs: [costEntry("E2", "50.00", "P2")] })],
        revenue: {
          projects: [
            { id: "P1", name: "Alpha" },
            { id: "P2", name: "Beta" },
          ],
          revenueDocuments: [invoice("P1", "300.00", "2026-05-01"), invoice("P2", "100.00", "2026-05-01")],
        },
      },
      AS_OF,
    );
    expect(small.coverage[0].sample).toBe(2);
    expect(small.coverage[0].state).toBe("insufficient");
    expect(small.coverage[0].coverage).toBeNull();
    expect(small.coverage[0].revenue.toFixed(2)).toBe("400.00");
    expect(small.coverage[0].agentCost.toFixed(2)).toBe("150.00");
  });

  it("does not compute coverage when the micro-business module is inactive, keeping the spend", () => {
    const withoutRevenue = calculateAgentCostCoverage(
      { runs: coverageInputs.runs, revenue: null },
      AS_OF,
    );
    expect(withoutRevenue.revenueAvailable).toBe(false);
    expect(withoutRevenue.coverage).toEqual([]);
    expect(withoutRevenue.spend.find((row) => row.currency === "EUR")?.attributedCost.toFixed(2)).toBe("600.00");
  });
});

/**
 * Runs for the spend, merged-change and rework metrics: 6 accepted runs, 5 distinct
 * merged pull requests (one shared by two runs), one entry linked to two runs, two
 * distinct rework signals (one duplicated across runs).
 */
const spendRuns: CoverageRunInput[] = [
  run("R1", {
    costs: [costEntry("EA", "200.00", "P1"), costEntry("EB", "100.00", "P1", [], "USD")],
    pullRequestIds: ["pr1", "pr2"],
    mergedPullRequestIds: ["pr1"],
    reworkSignals: [
      { kind: "DEFECT", url: "https://example.test/1" },
      { kind: "REVERT", url: "https://example.test/1" },
    ],
  }),
  run("R2", {
    costs: [costEntry("EA", "200.00", "P1"), costEntry("EC", "40.00", "P1")],
    pullRequestIds: ["pr1"],
    mergedPullRequestIds: ["pr1"],
    reworkSignals: [{ kind: "DEFECT", url: "https://example.test/1" }],
  }),
  run("R3", { outcome: "REJECTED", costs: [costEntry("ED", "50.00", "P2")] }),
  run("R5", { pullRequestIds: ["pr3", "pr4"], mergedPullRequestIds: ["pr3", "pr4"] }),
  run("R6", { pullRequestIds: ["pr5"], mergedPullRequestIds: ["pr5"] }),
  run("R7", { pullRequestIds: ["pr6"], mergedPullRequestIds: ["pr6"] }),
  run("R8"),
  run("R9", { outcome: "UNKNOWN" }),
];

describe("calculateAgentCostCoverage — cost per accepted task, merged change and rework", () => {
  const report = calculateAgentCostCoverage({ runs: spendRuns, revenue: null }, AS_OF, { truncated: true });

  it("divides the total run spend by the accepted runs, per currency, rounded half-up", () => {
    // Run-level EUR spend: 200 (R1) + 240 (R2) + 50 (R3) = 490; USD: 100.
    // Accepted runs: R1, R2, R5, R6, R7, R8 = 6. EUR 490 / 6 = 81.666... -> 81.67.
    expect(report.acceptedRuns).toBe(6);
    expect(report.costPerAcceptedTask.map((row) => [row.currency, row.totalCost.toFixed(2), row.sample, row.state, row.value?.toFixed(2)])).toEqual([
      ["EUR", "490.00", 6, "ok", "81.67"],
      ["USD", "100.00", 6, "ok", "16.67"],
    ]);
  });

  it("divides the same run spend by the distinct merged pull requests", () => {
    // Merged PRs: pr1, pr3, pr4, pr5, pr6 = 5 (pr2 open). EUR 490 / 5 = 98.00; USD 100 / 5 = 20.00.
    expect(report.mergedPullRequests).toBe(5);
    expect(report.costPerMergedChange.map((row) => [row.currency, row.sample, row.state, row.value?.toFixed(2)])).toEqual([
      ["EUR", 5, "ok", "98.00"],
      ["USD", 5, "ok", "20.00"],
    ]);
  });

  it("computes the rework ratio from distinct signals over merged pull requests", () => {
    // Distinct signals: DEFECT /1 and REVERT /1 = 2 (duplicate DEFECT /1 ignored).
    expect(report.rework).toMatchObject({ signals: 2, mergedPullRequests: 5, sample: 5, state: "ok" });
    expect(report.rework.ratio?.toFixed(2)).toBe("0.40");
  });

  it("flags the truncated run read", () => {
    expect(report.truncated).toBe(true);
    expect(calculateAgentCostCoverage({ runs: spendRuns, revenue: null }, AS_OF).truncated).toBe(false);
  });

  it("withholds every metric below the sample threshold", () => {
    const small = calculateAgentCostCoverage(
      {
        runs: [
          run("R1", {
            costs: [costEntry("E1", "100.00", "P1")],
            mergedPullRequestIds: ["pr1"],
          }),
        ],
        revenue: null,
      },
      AS_OF,
    );
    expect(small.costPerAcceptedTask[0]).toMatchObject({ sample: 1, state: "insufficient", value: null });
    expect(small.costPerMergedChange[0]).toMatchObject({ sample: 1, state: "insufficient", value: null });
    expect(small.rework).toMatchObject({ state: "insufficient", ratio: null });
  });

  it("shows no-data, not zero, when there is no accepted run, no merged request or no cost", () => {
    const onlyRejected = calculateAgentCostCoverage(
      { runs: [run("R1", { outcome: "REJECTED", costs: [costEntry("E1", "50.00", "P1")] })], revenue: null },
      AS_OF,
    );
    expect(onlyRejected.costPerAcceptedTask[0]).toMatchObject({ sample: 0, state: "no-data", value: null });
    expect(onlyRejected.costPerMergedChange[0]).toMatchObject({ sample: 0, state: "no-data", value: null });
    expect(onlyRejected.rework).toMatchObject({ state: "no-data", ratio: null });

    const costless = calculateAgentCostCoverage(
      {
        runs: Array.from({ length: 5 }, (_, index) =>
          run(`R${index}`, { mergedPullRequestIds: [`pr${index}`] }),
        ),
        revenue: null,
      },
      AS_OF,
    );
    expect(costless.costPerAcceptedTask).toEqual([]);
    expect(costless.costPerMergedChange).toEqual([]);
    expect(costless.spend).toEqual([]);
    expect(costless.rework.state).toBe("ok");
    expect(costless.rework.ratio?.toFixed(2)).toBe("0.00");
  });

  it("keeps a cost entry linked to several runs twice in run spend but once in coverage spend", () => {
    // EA (200) is linked to R1 and R2: EUR run spend 490 includes it twice.
    const eurSpend = report.costPerAcceptedTask.find((row) => row.currency === "EUR")!;
    expect(eurSpend.totalCost.toFixed(2)).toBe("490.00");
    const withRevenue = calculateAgentCostCoverage(
      {
        runs: spendRuns,
        revenue: {
          projects: [{ id: "P1", name: "Alpha" }],
          revenueDocuments: [invoice("P1", "1000.00", "2026-05-01")],
        },
      },
      AS_OF,
    );
    // Distinct entries attached to projects: EA 200 + EC 40 + ED 50 (P2) = 290; EB 100 USD.
    const eurCoverageSpend = withRevenue.spend.find((row) => row.currency === "EUR")!;
    expect(eurCoverageSpend.attributedCost.toFixed(2)).toBe("290.00");
  });
});

describe("documented formulas", () => {
  it("states coverage as a ratio and never as a causal return", () => {
    expect(AGENT_COST_COVERAGE_FORMULAS.coverage).toContain("Couverture =");
    expect(AGENT_COST_COVERAGE_FORMULAS.coverage).toContain("ratio");
    expect(AGENT_COST_COVERAGE_FORMULAS.coverage).toContain("jamais une causalité");
    expect(Object.values(AGENT_COST_COVERAGE_FORMULAS).every((text) => text.trim().length > 0)).toBe(true);
  });
});
