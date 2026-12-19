import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  confidenceForSampleMonths,
  summarizeMonthlySeries,
  upperMedian,
  type MonthlySample,
} from "./statistics";

/**
 * Shared statistics (M17-02): stable, trending, spiky, seasonal and sparse series pin
 * the documented formulas. Fictitious data only.
 */

function samples(entries: readonly [string, string][]): MonthlySample[] {
  return entries.map(([monthKey, total]) => ({
    monthKey,
    total: new Decimal(total),
  }));
}

const YEAR_2026 = [
  "2026-01",
  "2026-02",
  "2026-03",
  "2026-04",
  "2026-05",
  "2026-06",
] as const;

describe("summarizeMonthlySeries", () => {
  it("pins a stable series", () => {
    const summary = summarizeMonthlySeries({
      samples: samples(YEAR_2026.map((month) => [month, "100"])),
      targetMonth: 11,
    });

    expect(summary.median).toBe("100.00");
    expect(summary.average).toBe("100.00");
    expect(summary.min).toBe("100.00");
    expect(summary.max).toBe("100.00");
    expect(summary.trend).toBe("stable");
    expect(summary.trendPercent).toBe("0.0");
    expect(summary.baseline).toBe("100.00");
    expect(summary.seasonal.applied).toBe(false);
  });

  it("reports a rising trend without extrapolating it", () => {
    const summary = summarizeMonthlySeries({
      samples: samples([
        ["2026-05", "50"],
        ["2026-06", "60"],
        ["2026-07", "70"],
        ["2026-08", "80"],
        ["2026-09", "90"],
        ["2026-10", "100"],
      ]),
      targetMonth: 11,
    });

    expect(summary.median).toBe("75.00");
    expect(summary.trend).toBe("up");
    expect(summary.trendPercent).toBe("50.0");
    // Baseline stays the median: trend is evidence only.
    expect(summary.baseline).toBe("75.00");
  });

  it("resists a single spiky month with the median and the upper median", () => {
    const summary = summarizeMonthlySeries({
      samples: samples([
        ["2026-01", "100"],
        ["2026-02", "100"],
        ["2026-03", "100"],
        ["2026-04", "100"],
        ["2026-05", "100"],
        ["2026-06", "1000"],
      ]),
      targetMonth: 11,
      measure: "upperMedian",
    });

    expect(summary.median).toBe("100.00");
    expect(summary.upperMedian).toBe("100.00");
    expect(summary.average).toBe("250.00");
    expect(summary.max).toBe("1000.00");
    expect(summary.baseline).toBe("100.00");
  });

  it("applies a seasonal baseline only with two years of the target month and enough samples", () => {
    const entries: [string, string][] = [];
    for (const year of [2025, 2026]) {
      for (let month = 1; month <= 12; month += 1) {
        const key = `${year}-${String(month).padStart(2, "0")}`;
        entries.push([key, month === 11 ? "200" : "100"]);
      }
    }

    const summary = summarizeMonthlySeries({
      samples: samples(entries),
      targetMonth: 11,
      measure: "upperMedian",
    });

    expect(summary.seasonal).toMatchObject({
      applied: true,
      targetMonth: "11",
      status: "applied",
      sameMonthMedian: "200.00",
    });
    expect(summary.seasonal.sameMonthSamples).toEqual([
      { month: "2025-11", total: "200.00" },
      { month: "2026-11", total: "200.00" },
    ]);
    expect(summary.median).toBe("100.00");
    expect(summary.baseline).toBe("200.00");
  });

  it("refuses seasonality with one sample per target month but too few months overall", () => {
    const summary = summarizeMonthlySeries({
      samples: samples([
        ["2025-11", "200"],
        ["2026-01", "100"],
        ["2026-02", "100"],
        ["2026-03", "100"],
        ["2026-04", "100"],
        ["2026-11", "200"],
      ]),
      targetMonth: 11,
    });

    expect(summary.seasonal.applied).toBe(false);
    expect(summary.seasonal.status).toBe("insufficient-samples");
    expect(summary.baseline).toBe("100.00");
  });

  it("refuses seasonality when the target month appears in a single year", () => {
    const summary = summarizeMonthlySeries({
      samples: samples(
        Array.from({ length: 12 }, (_, index) => {
          const month = String(index + 1).padStart(2, "0");
          return [`2026-${month}`, month === "11" ? "200" : "100"] as [string, string];
        }),
      ),
      targetMonth: 11,
    });

    expect(summary.seasonal.applied).toBe(false);
    expect(summary.seasonal.status).toBe("insufficient-years");
    expect(summary.baseline).toBe("100.00");
  });

  it("treats a short sparse series as insufficient rather than seasonal", () => {
    const summary = summarizeMonthlySeries({
      samples: samples([
        ["2026-05", "100"],
        ["2026-06", "120"],
        ["2026-07", "80"],
      ]),
      targetMonth: 11,
    });

    expect(summary.sampleMonths).toEqual(["2026-05", "2026-06", "2026-07"]);
    expect(summary.seasonal.applied).toBe(false);
    expect(summary.baseline).toBe("100.00");
  });
});

describe("upperMedian", () => {
  it("takes the median of the sorted upper half", () => {
    expect(upperMedian([new Decimal(10), new Decimal(20), new Decimal(30), new Decimal(100)]).toFixed(2)).toBe("65.00");
    expect(
      upperMedian([
        new Decimal(100),
        new Decimal(100),
        new Decimal(100),
        new Decimal(100),
        new Decimal(100),
        new Decimal(1000),
      ]).toFixed(2),
    ).toBe("100.00");
  });
});

describe("confidenceForSampleMonths", () => {
  it("maps sample counts to the M17-01 vocabulary", () => {
    expect(confidenceForSampleMonths(3)).toBe("LOW");
    expect(confidenceForSampleMonths(4)).toBe("MEDIUM");
    expect(confidenceForSampleMonths(5)).toBe("MEDIUM");
    expect(confidenceForSampleMonths(6)).toBe("HIGH");
    expect(confidenceForSampleMonths(24)).toBe("HIGH");
  });
});
