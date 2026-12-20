import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { BusinessExpenseRecord } from "@/modules/micro-business/expenses";
import {
  calculateForecast,
  forecastRecordInputSchema,
  MIN_BURN_DAYS_WITH_DATA,
  UnknownForecastRuleVersionError,
  type ForecastEstimateInput,
  type ForecastInputs,
  type ForecastOverrideInput,
  type ForecastProject,
  type ForecastSubscriptionInput,
} from "./forecast";
import type { CostEntryInput, RevenueDocumentInput } from "./rules";

const d = parseDateOnly;
const AS_OF = d("2026-06-30");

function project(id: string, name: string, endDate: string | null, currency = "EUR"): ForecastProject {
  return { id, name, currency, endDate: endDate === null ? null : d(endDate) };
}

function invoice(projectId: string, amount: string, issuedOn: string, currency = "EUR"): RevenueDocumentInput {
  return {
    projectId,
    currency,
    kind: "INVOICE",
    amount: new Decimal(amount),
    issuedOn: d(issuedOn),
    recognizedOn: null,
    recognizedAmount: null,
  };
}

function cost(
  amount: string,
  periodStart: string,
  projectId: string | null,
  allocations: [string | null, string][] = [],
  currency = "EUR",
): CostEntryInput {
  return {
    amount: new Decimal(amount),
    currency,
    periodStart: d(periodStart),
    projectId,
    allocations: allocations.map(([projectId, value]) => ({ projectId, amount: new Decimal(value) })),
  };
}

function estimate(
  projectId: string,
  amount: string,
  recordedOn: string,
  extra: Partial<ForecastEstimateInput> = {},
): ForecastEstimateInput {
  return {
    id: extra.id ?? `est-${projectId}-${recordedOn}`,
    projectId,
    currency: "EUR",
    amount: new Decimal(amount),
    rationale: "estimé",
    recordedOn: d(recordedOn),
    createdBy: "owner-1",
    createdAt: d(recordedOn),
    ...extra,
  };
}

function override(
  id: string,
  projectId: string,
  amount: string,
  recordedOn: string,
  extra: Partial<ForecastOverrideInput> = {},
): ForecastOverrideInput {
  return {
    id,
    projectId,
    currency: "EUR",
    amount: new Decimal(amount),
    rationale: "surcharge",
    recordedOn: d(recordedOn),
    createdBy: "owner-1",
    createdAt: d(recordedOn),
    revokedAt: null,
    revokedBy: null,
    ...extra,
  };
}

function subscription(extra: Partial<ForecastSubscriptionInput> = {}): ForecastSubscriptionInput {
  return {
    id: "sub-1",
    provider: "OpenAI",
    plan: "Team",
    seats: 1,
    seatPrice: new Decimal("10.00"),
    currency: "EUR",
    frequency: "MONTHLY",
    startDate: d("2026-01-05"),
    cancelledOn: null,
    ...extra,
  };
}

function expense(extra: Partial<BusinessExpenseRecord> = {}): BusinessExpenseRecord {
  return {
    id: "exp-1",
    label: "Hébergement",
    vendor: null,
    kind: "EXPENSE",
    amount: new Decimal("30.00"),
    currency: "EUR",
    frequency: "MONTHLY",
    startDate: d("2026-01-10"),
    endDate: null,
    notes: null,
    ...extra,
  };
}

/**
 * Fictitious golden scenario: every figure is computed by hand in the comments.
 *
 * As-of 2026-06-30; burn window 2026-04-02..2026-06-30 (90 days).
 * P1 "Refonte" ends 2026-09-30 (92 days remaining), P2 "Audit" ends 2026-07-31
 * (31 days remaining), P3 has no end date and no data.
 */
const GOLDEN: ForecastInputs = {
  projects: [
    project("P1", "Refonte", "2026-09-30"),
    project("P2", "Audit", "2026-07-31"),
    project("P3", "Sans fin", null),
  ],
  revenueDocuments: [invoice("P1", "1000.00", "2026-05-10"), invoice("P2", "500.00", "2026-06-01")],
  costEntries: [
    // Outside the burn window but in the ledger: counted in actual to date only.
    cost("100.00", "2026-01-10", "P1"),
    // Inside the window: P1 actual 900, 1 day of data only (below the minimum).
    cost("900.00", "2026-05-15", "P1"),
    // 14 days of 10.00 for P2: 140 total, enough for the burn fallback.
    ...Array.from({ length: MIN_BURN_DAYS_WITH_DATA }, (_, index) =>
      cost("10.00", `2026-04-${String(5 + index).padStart(2, "0")}`, "P2"),
    ),
    // Unallocated overhead: attributed by profitability v1, outside the EAC.
    cost("60.00", "2026-05-20", null),
    // After the as-of day: never read.
    cost("50.00", "2026-07-01", "P1"),
  ],
  estimates: [
    estimate("P1", "300.00", "2026-06-01", { id: "est-1" }),
    estimate("P1", "200.00", "2026-06-15", { id: "est-2" }),
    // Stated after the as-of day: ignored.
    estimate("P1", "999.00", "2026-07-01", { id: "est-3" }),
  ],
  overrides: [
    override("ovr-1", "P2", "999.99", "2026-06-20"),
    // Revoked overrides have no effect.
    override("ovr-2", "P1", "1.00", "2026-06-10", { revokedAt: d("2026-06-11") }),
  ],
  subscriptions: [
    // Renewals 07-15, 08-15, 09-15: 3 × (2 × 50) = 300.
    subscription({ id: "sub-a", seats: 2, seatPrice: new Decimal("50.00"), startDate: d("2026-01-15") }),
    // Cancelled on 08-01 (first unbilled day): only 07-05 counts, 10.
    subscription({ id: "sub-b", startDate: d("2026-01-05"), cancelledOn: d("2026-08-01") }),
    // Yearly renewal on 07-20: 120.
    subscription({
      id: "sub-c",
      frequency: "YEARLY",
      seatPrice: new Decimal("120.00"),
      startDate: d("2026-07-20"),
    }),
  ],
  businessExpenses: [
    // 07-10, 08-10, 09-10: 3 × 30 = 90.
    expense(),
    // 07-20 only (08-20 is past the series end): 5.
    expense({ id: "exp-2", amount: new Decimal("5.00"), startDate: d("2026-01-20"), endDate: d("2026-08-15") }),
  ],
};

const rowOf = (result: ReturnType<typeof calculateForecast>, projectId: string) =>
  result.projects.find((row) => row.projectId === projectId)!;

describe("calculateForecast — golden values (rules v1)", () => {
  const result = calculateForecast(GOLDEN, AS_OF);

  it("separates observed actuals, estimated remaining and prorated recurring costs", () => {
    // EUR revenue to date: P1 1000, P2 500 -> weights 2:1 on every occurrence.
    // P1: actual 100 + 900 = 1000; estimate 200 (latest dated 06-15).
    // P2: actual 140; burn 140 ÷ 90 × 31 days = 48.22 (482200 / 9000 = 48.2222...); override 999.99.
    // P1 recurring: subscriptions 66.67 + 6.67 + 80.00 + 100.00 + 100.00 = 353.34;
    //                expenses 20.00 + 3.33 + 30.00 + 30.00 = 83.33; total 436.67.
    // P2 recurring: subscriptions 33.33 + 3.33 + 40.00 = 76.66;
    //                expenses 10.00 + 1.67 = 11.67; total 88.33.
    const p1 = rowOf(result, "P1");
    const p2 = rowOf(result, "P2");

    expect(p1.actualToDate.toFixed(2)).toBe("1000.00");
    expect(p1.remaining.state).toBe("estimate");
    expect(p1.remaining.amount?.toFixed(2)).toBe("200.00");
    expect(p1.recurring.subscriptions.toFixed(2)).toBe("353.34");
    expect(p1.recurring.businessExpenses.toFixed(2)).toBe("83.33");
    expect(p1.recurring.total.toFixed(2)).toBe("436.67");
    expect(p1.computedTotal?.toFixed(2)).toBe("1636.67");
    expect(p1.overridden).toBe(false);
    expect(p1.total?.toFixed(2)).toBe("1636.67");

    expect(p2.actualToDate.toFixed(2)).toBe("140.00");
    expect(p2.remaining.state).toBe("burn");
    expect(p2.remaining.amount?.toFixed(2)).toBe("48.22");
    expect(p2.recurring.total.toFixed(2)).toBe("88.33");
    expect(p2.computedTotal?.toFixed(2)).toBe("276.55");
    expect(p2.overridden).toBe(true);
    expect(p2.override?.id).toBe("ovr-1");
    expect(p2.total?.toFixed(2)).toBe("999.99");
  });

  it("conserves recurring occurrences by currency: allocated + unallocated = total", () => {
    expect(result.currencies).toEqual([
      expect.objectContaining({ currency: "EUR" }),
    ]);
    const eur = result.currencies[0];
    // Occurrences: subscriptions 300 + 10 + 120 = 430; expenses 90 + 5 = 95; total 525.
    expect(eur.total.toFixed(2)).toBe("525.00");
    expect(eur.allocated.plus(eur.unallocated).toFixed(2)).toBe(eur.total.toFixed(2));
    expect(eur.unallocated.toFixed(2)).toBe("0.00");
  });

  it("keeps the method version on the result", () => {
    expect(result.ruleVersion).toBe("v1");
    expect(result.asOf).toBe(AS_OF);
    expect(result.truncated).toBe(false);
  });

  it("never creates a row for a project with no data", () => {
    expect(result.projects.map((row) => row.projectId)).toEqual(["P2", "P1"]);
  });
});

describe("determinism and versioning", () => {
  it("gives identical outputs whatever the input order", () => {
    const shuffled: ForecastInputs = {
      projects: [...GOLDEN.projects].reverse(),
      revenueDocuments: [...GOLDEN.revenueDocuments].reverse(),
      costEntries: [...GOLDEN.costEntries].reverse(),
      estimates: [...GOLDEN.estimates].reverse(),
      overrides: [...GOLDEN.overrides].reverse(),
      subscriptions: [...GOLDEN.subscriptions].reverse(),
      businessExpenses: [...GOLDEN.businessExpenses].reverse(),
    };

    expect(calculateForecast(shuffled, AS_OF)).toEqual(calculateForecast(GOLDEN, AS_OF));
  });

  it("refuses an unknown rule version", () => {
    expect(() => calculateForecast(GOLDEN, AS_OF, "v99")).toThrow(UnknownForecastRuleVersionError);
  });
});

describe("remaining work — sparse and boundary cases", () => {
  function single(extra: Partial<ForecastInputs>, endDate: string | null = "2026-09-30") {
    return calculateForecast(
      {
        projects: [project("P1", "Refonte", endDate)],
        revenueDocuments: [],
        costEntries: [],
        estimates: [],
        overrides: [],
        subscriptions: [],
        businessExpenses: [],
        ...extra,
      },
      AS_OF,
    );
  }

  it("is insufficient without an end date (never zero) and an override can still give a total", () => {
    const withoutOverride = rowOf(single({ costEntries: [cost("100.00", "2026-05-01", "P1")] }, null), "P1");
    expect(withoutOverride.remaining).toEqual({ state: "insufficient", amount: null, reason: "no-end-date" });
    expect(withoutOverride.computedTotal).toBeNull();
    expect(withoutOverride.total).toBeNull();

    const withOverride = rowOf(
      single(
        {
          costEntries: [cost("100.00", "2026-05-01", "P1")],
          overrides: [override("ovr-1", "P1", "450.00", "2026-06-30")],
        },
        null,
      ),
      "P1",
    );
    expect(withOverride.computedTotal).toBeNull();
    expect(withOverride.total?.toFixed(2)).toBe("450.00");
    expect(withOverride.overridden).toBe(true);
  });

  it("is complete (0 remaining) when the end date is reached or passed", () => {
    const exactly = rowOf(
      single({ costEntries: [cost("100.00", "2026-05-01", "P1")] }, "2026-06-30"),
      "P1",
    );
    expect(exactly.remaining.state).toBe("complete");
    expect(exactly.remaining.amount?.toFixed(2)).toBe("0.00");
    expect(exactly.computedTotal?.toFixed(2)).toBe("100.00");

    const passed = rowOf(
      single(
        {
          costEntries: [cost("100.00", "2026-05-01", "P1")],
          estimates: [estimate("P1", "500.00", "2026-06-01")],
        },
        "2026-06-15",
      ),
      "P1",
    );
    expect(passed.remaining.state).toBe("complete");
    expect(passed.computedTotal?.toFixed(2)).toBe("100.00");
  });

  it("is insufficient when burn has fewer than the minimum days of data", () => {
    const entries = Array.from({ length: MIN_BURN_DAYS_WITH_DATA - 1 }, (_, index) =>
      cost("10.00", `2026-04-${String(5 + index).padStart(2, "0")}`, "P1"),
    );
    const row = rowOf(single({ costEntries: entries }), "P1");
    expect(row.remaining).toEqual({
      state: "insufficient",
      amount: null,
      reason: "no-estimate-no-burn",
    });
    expect(row.computedTotal).toBeNull();
    expect(row.total).toBeNull();
  });

  it("includes exactly the last 90 days in the burn window", () => {
    const inside = Array.from({ length: MIN_BURN_DAYS_WITH_DATA - 1 }, (_, index) =>
      cost("10.00", `2026-04-${String(3 + index).padStart(2, "0")}`, "P1"),
    );
    // 2026-04-02 is the first day of the window; 2026-04-01 is outside.
    const row = rowOf(
      single({
        costEntries: [...inside, cost("10.00", "2026-04-02", "P1"), cost("1.00", "2026-04-01", "P1")],
      }),
      "P1",
    );
    expect(row.remaining.state).toBe("burn");
    expect(row.remaining.state === "burn" && row.remaining.daysWithData).toBe(MIN_BURN_DAYS_WITH_DATA);
    // 140.00 in the window ÷ 90 × 92 remaining days = 143.111... -> 143.11.
    expect(row.remaining.amount?.toFixed(2)).toBe("143.11");
  });

  it("rounds the burn projection half-up once at the cent", () => {
    // 1 cent over 90 days × 45 remaining days = 0.5 cent -> rounds to 1 cent.
    const entries = Array.from({ length: MIN_BURN_DAYS_WITH_DATA }, (_, index) =>
      cost(index === 0 ? "0.01" : "0.00", `2026-05-${String(1 + index).padStart(2, "0")}`, "P1"),
    );
    const row = rowOf(single({ costEntries: entries }, "2026-08-14"), "P1");
    expect(row.remaining.state).toBe("burn");
    // 2026-06-30 -> 2026-08-14 is 45 days.
    expect(row.remaining.state === "burn" && row.remaining.remainingDays).toBe(45);
    expect(row.remaining.amount?.toFixed(2)).toBe("0.01");
  });

  it("uses the latest estimate dated on or before the as-of day", () => {
    const row = rowOf(
      single({
        estimates: [
          estimate("P1", "100.00", "2026-05-01", { id: "a" }),
          estimate("P1", "200.00", "2026-06-01", { id: "b" }),
          estimate("P1", "300.00", "2026-07-01", { id: "c" }),
        ],
      }),
      "P1",
    );
    expect(row.remaining.state === "estimate" && row.remaining.estimate.id).toBe("b");
    expect(row.remaining.amount?.toFixed(2)).toBe("200.00");
  });

  it("keeps currencies apart: a cost in another currency never mixes with the estimate", () => {
    const row = rowOf(
      single({
        costEntries: [cost("100.00", "2026-05-01", "P1", [], "EUR")],
        estimates: [estimate("P1", "50.00", "2026-06-01", { currency: "USD" })],
      }),
      "P1",
    );
    // The EUR row has no estimate and 1 day of data: insufficient, not 50.
    expect(row.currency).toBe("EUR");
    expect(row.remaining.state).toBe("insufficient");
  });
});

describe("recurring engagements", () => {
  it("counts a renewal falling exactly on the project end date, and none after", () => {
    const inputs: ForecastInputs = {
      projects: [project("P1", "Refonte", "2026-07-15")],
      revenueDocuments: [invoice("P1", "100.00", "2026-05-01")],
      costEntries: [],
      estimates: [],
      overrides: [],
      subscriptions: [subscription({ startDate: d("2026-06-15"), seatPrice: new Decimal("10.00") })],
      businessExpenses: [],
    };
    const result = calculateForecast(inputs, AS_OF);
    // Only 2026-07-15 is strictly after the as-of day and at or before the end date.
    expect(rowOf(result, "P1").recurring.subscriptions.toFixed(2)).toBe("10.00");
  });

  it("excludes renewals on or after the cancellation day", () => {
    const inputs: ForecastInputs = {
      projects: [project("P1", "Refonte", "2026-09-30")],
      revenueDocuments: [invoice("P1", "100.00", "2026-05-01")],
      costEntries: [],
      estimates: [],
      overrides: [],
      subscriptions: [
        subscription({ startDate: d("2026-06-15"), cancelledOn: d("2026-08-15"), seatPrice: new Decimal("10.00") }),
      ],
      businessExpenses: [],
    };
    // Renewals: 07-15 counted; 08-15 is the first unbilled day.
    expect(rowOf(calculateForecast(inputs, AS_OF), "P1").recurring.subscriptions.toFixed(2)).toBe("10.00");
  });

  it("leaves occurrences unallocated when no project with revenue covers them", () => {
    const inputs: ForecastInputs = {
      projects: [
        project("P1", "Refonte", "2026-07-31"),
        project("P2", "Audit", "2026-09-30"),
      ],
      // P2 has no recognised revenue: it cannot receive recurring costs.
      revenueDocuments: [invoice("P1", "100.00", "2026-05-01")],
      costEntries: [],
      estimates: [],
      overrides: [],
      subscriptions: [
        subscription({ startDate: d("2026-06-15"), seatPrice: new Decimal("10.00") }),
      ],
      businessExpenses: [],
    };
    const result = calculateForecast(inputs, AS_OF);
    // 07-15 goes to P1; 08-15 and 09-15 fall after P1's end date: unallocated.
    expect(rowOf(result, "P1").recurring.subscriptions.toFixed(2)).toBe("10.00");
    expect(result.currencies[0].total.toFixed(2)).toBe("30.00");
    expect(result.currencies[0].allocated.toFixed(2)).toBe("10.00");
    expect(result.currencies[0].unallocated.toFixed(2)).toBe("20.00");
  });

  it("spreads an occurrence with the largest remainder and conserves the total", () => {
    const inputs: ForecastInputs = {
      projects: [
        project("A", "Alpha", "2026-07-31"),
        project("B", "Beta", "2026-07-31"),
        project("C", "Gamma", "2026-07-31"),
      ],
      revenueDocuments: [
        invoice("A", "1.00", "2026-05-01"),
        invoice("B", "1.00", "2026-05-01"),
        invoice("C", "1.00", "2026-05-01"),
      ],
      costEntries: [],
      estimates: [],
      overrides: [],
      subscriptions: [
        subscription({ startDate: d("2026-07-10"), seatPrice: new Decimal("1.00") }),
      ],
      businessExpenses: [],
    };
    const result = calculateForecast(inputs, AS_OF);
    const shares = ["A", "B", "C"].map((id) => rowOf(result, id).recurring.subscriptions);
    expect(shares.map((share) => share.toFixed(2))).toEqual(["0.34", "0.33", "0.33"]);
    expect(shares.reduce((sum, share) => sum.plus(share), new Decimal(0)).toFixed(2)).toBe("1.00");
  });

  it("flags recurring as truncated past the ten-year horizon", () => {
    const inputs: ForecastInputs = {
      projects: [project("P1", "Refonte", "2045-01-01")],
      revenueDocuments: [invoice("P1", "100.00", "2026-05-01")],
      costEntries: [],
      estimates: [],
      overrides: [],
      subscriptions: [subscription({ frequency: "YEARLY", startDate: d("2026-07-01") })],
      businessExpenses: [],
    };
    const result = calculateForecast(inputs, AS_OF);
    expect(result.truncated).toBe(true);
    expect(result.currencies[0]?.currency).toBe("EUR");
  });
});

describe("forecastRecordInputSchema", () => {
  const valid = {
    projectId: "P1",
    currency: "EUR",
    amount: "1 200,50",
    rationale: "Solde du devis",
    recordedOn: "2026-06-30",
  };

  it("parses the form strings into an exact amount and a calendar day", () => {
    const parsed = forecastRecordInputSchema.safeParse(valid);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.amount.toFixed(2)).toBe("1200.50");
    expect(parsed.data.recordedOn.getTime()).toBe(d("2026-06-30").getTime());
  });

  it("refuses a missing rationale, a negative amount, an unknown currency and a bad date", () => {
    expect(forecastRecordInputSchema.safeParse({ ...valid, rationale: "   " }).success).toBe(false);
    expect(forecastRecordInputSchema.safeParse({ ...valid, amount: "-1,00" }).success).toBe(false);
    expect(forecastRecordInputSchema.safeParse({ ...valid, currency: "XYZ" }).success).toBe(false);
    expect(forecastRecordInputSchema.safeParse({ ...valid, recordedOn: "30/06/2026" }).success).toBe(false);
  });
});
