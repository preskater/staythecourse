import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly, toDateOnlyString } from "@/lib/dates";
import type { BusinessExpenseRecord } from "./expenses";
import {
  DEFAULT_BASE_DELAY_DAYS,
  DEFAULT_SIGNED_TERM_DAYS,
  DEFAULT_WORST_DELAY_DAYS,
  FORECAST_BUCKETS,
  computeCashForecast,
  parseForecastParams,
  resolveForecastAssumptions,
  type CashForecastData,
  type ForecastReceivable,
  type ForecastSignedQuote,
} from "./cash-forecast";

const d = parseDateOnly;
const dec = (value: string) => new Decimal(value);

function receivable(overrides: Partial<ForecastReceivable> = {}): ForecastReceivable {
  return {
    id: "r-1",
    source: "MANUAL",
    label: "Facture Refonte",
    amount: dec("100.00"),
    currency: "EUR",
    dueDay: d("2026-10-15"),
    clientKey: "client:c-1",
    clientName: "Studio Lumen",
    ...overrides,
  };
}

function quote(overrides: Partial<ForecastSignedQuote> = {}): ForecastSignedQuote {
  return {
    id: "q-1",
    label: "Devis D-1",
    amount: dec("200.00"),
    currency: "EUR",
    issueDay: d("2026-09-20"),
    ...overrides,
  };
}

function expense(overrides: Partial<BusinessExpenseRecord> = {}): BusinessExpenseRecord {
  return {
    id: "e-1",
    label: "Logiciel",
    vendor: null,
    kind: "EXPENSE",
    amount: dec("30.00"),
    currency: "EUR",
    frequency: "MONTHLY",
    startDate: d("2026-10-05"),
    endDate: null,
    notes: null,
    ...overrides,
  };
}

const AS_OF = d("2026-10-01");

function data(overrides: Partial<CashForecastData> = {}): CashForecastData {
  return {
    asOf: AS_OF,
    receivables: [],
    signedQuotes: [],
    businessExpenses: [],
    historyDelays: [],
    ...overrides,
  };
}

const overrides = { signedTermDays: 30, baseDelayDays: 10, worstDelayDays: 40 };

function scenario(result: ReturnType<typeof computeCashForecast>, name: "BEST" | "BASE" | "WORST") {
  return result.currencies[0].scenarios.find((item) => item.scenario === name)!;
}

describe("resolveForecastAssumptions", () => {
  it("uses explicit defaults and flags insufficient history", () => {
    const resolved = resolveForecastAssumptions({}, []);
    expect(resolved).toEqual({
      signedTermDays: DEFAULT_SIGNED_TERM_DAYS,
      baseDelayDays: DEFAULT_BASE_DELAY_DAYS,
      baseDelaySource: "default",
      worstDelayDays: DEFAULT_WORST_DELAY_DAYS,
      worstDelaySource: "default",
      history: { sampleCount: 0, meanDelayDays: null, maxDelayDays: null, sufficient: false },
    });

    const sparse = resolveForecastAssumptions({}, [2, 4]);
    expect(sparse.history).toEqual({
      sampleCount: 2,
      meanDelayDays: 3,
      maxDelayDays: 4,
      sufficient: false,
    });
    expect(sparse.baseDelaySource).toBe("default");
    expect(sparse.baseDelayDays).toBe(30);
  });

  it("derives the base and worst delays from observed history once enough invoices are settled", () => {
    const resolved = resolveForecastAssumptions({}, [0, 10, 20, 7]);
    expect(resolved.history).toEqual({
      sampleCount: 4,
      meanDelayDays: 9,
      maxDelayDays: 20,
      sufficient: true,
    });
    expect(resolved).toMatchObject({
      baseDelayDays: 9,
      baseDelaySource: "history",
      worstDelayDays: 20,
      worstDelaySource: "history",
    });
  });

  it("prefers configured overrides and keeps worst at least equal to base", () => {
    const configured = resolveForecastAssumptions(
      { signedTermDays: 45, baseDelayDays: 12, worstDelayDays: 30 },
      [0, 0, 0],
    );
    expect(configured).toMatchObject({
      signedTermDays: 45,
      baseDelayDays: 12,
      baseDelaySource: "configured",
      worstDelayDays: 30,
      worstDelaySource: "configured",
    });

    const clamped = resolveForecastAssumptions({ baseDelayDays: 40, worstDelayDays: 10 });
    expect(clamped.worstDelayDays).toBe(40);
    expect(clamped.worstDelaySource).toBe("configured");
  });

  it("refuses invalid delays and assumption values", () => {
    expect(() => resolveForecastAssumptions({}, [-1])).toThrow(RangeError);
    expect(() => resolveForecastAssumptions({ baseDelayDays: 1.5 })).toThrow(RangeError);
    expect(() => resolveForecastAssumptions({ signedTermDays: 400 })).toThrow(RangeError);
  });
});

describe("parseForecastParams", () => {
  it("parses absent and valid URL assumptions", () => {
    expect(parseForecastParams({})).toEqual({
      overrides: { signedTermDays: null, baseDelayDays: null, worstDelayDays: null },
      ignored: [],
    });
    expect(parseForecastParams({ term: "0", base: "15", worst: "45" })).toEqual({
      overrides: { signedTermDays: 0, baseDelayDays: 15, worstDelayDays: 45 },
      ignored: [],
    });
    expect(parseForecastParams({ term: "365" }).overrides.signedTermDays).toBe(365);
  });

  it("ignores malformed values and a worst delay below the base delay", () => {
    expect(parseForecastParams({ term: "abc", base: "-1", worst: "400" })).toEqual({
      overrides: { signedTermDays: null, baseDelayDays: null, worstDelayDays: null },
      ignored: ["term", "base", "worst"],
    });
    expect(parseForecastParams({ term: "1.5", base: "10", worst: "5" })).toEqual({
      overrides: { signedTermDays: null, baseDelayDays: 10, worstDelayDays: null },
      ignored: ["term", "worst"],
    });
  });
});

describe("computeCashForecast", () => {
  const baseData = data({
    receivables: [receivable()],
    signedQuotes: [quote()],
    businessExpenses: [expense()],
  });

  it("computes the three scenarios with their documented levers", () => {
    const result = computeCashForecast(baseData, overrides);
    const best = scenario(result, "BEST");
    const base = scenario(result, "BASE");
    const worst = scenario(result, "WORST");

    // BEST: invoice on 2026-10-15 (bucket 0), quote 2026-09-20 + 30 = 2026-10-20
    // (bucket 0), expense 2026-10-05 (bucket 0).
    expect(best.buckets[0]).toMatchObject({
      label: "J0–J29",
      constatedInflow: dec("100"),
      estimatedInflow: dec("200"),
      estimatedOutflow: dec("30"),
      net: dec("270"),
    });
    expect(best.buckets.map((bucket) => bucket.net.toFixed())).toEqual([
      "270",
      "-30",
      "-30",
    ]);
    expect(best.total.net).toEqual(dec("210"));

    // BASE: invoice + 10 days = 2026-10-25 (still bucket 0).
    expect(base.buckets[0].constatedInflow).toEqual(dec("100"));
    expect(base.total).toMatchObject({
      constatedInflow: dec("100"),
      estimatedInflow: dec("200"),
      estimatedOutflow: dec("90"),
      net: dec("210"),
    });

    // WORST: invoice + 40 days = 2026-11-24 (bucket 1), quote excluded, expenses stay.
    expect(worst.buckets[0]).toMatchObject({
      constatedInflow: dec("0"),
      estimatedInflow: dec("0"),
      estimatedOutflow: dec("30"),
      net: dec("-30"),
    });
    expect(worst.buckets[1].constatedInflow).toEqual(dec("100"));
    expect(worst.lines.some((line) => line.category === "SIGNED_WORK")).toBe(false);
  });

  it("classifies actual receivables as constated and quotes, expenses and reserves as estimated", () => {
    const result = computeCashForecast(
      data({
        receivables: [receivable()],
        signedQuotes: [quote()],
        businessExpenses: [
          expense(),
          expense({ id: "e-2", label: "TVA", kind: "OBLIGATION", amount: dec("50"), startDate: d("2026-10-10") }),
          expense({ id: "e-3", label: "Réserve", kind: "RESERVE", amount: dec("20"), startDate: d("2026-10-12") }),
        ],
      }),
      overrides,
    );
    const base = scenario(result, "BASE");
    const categories = new Map(base.lines.map((line) => [line.category, line]));
    expect(categories.get("RECEIVABLE_MANUAL")).toMatchObject({
      actuality: "CONSTATED",
      direction: "INFLOW",
    });
    for (const category of ["SIGNED_WORK", "EXPENSE", "OBLIGATION", "RESERVE"] as const) {
      expect(categories.get(category)).toMatchObject({
        actuality: "ESTIMATED",
        direction: category === "SIGNED_WORK" ? "INFLOW" : "OUTFLOW",
      });
    }
    expect(base.buckets[0].estimatedOutflow).toEqual(dec("100"));
  });

  it("places boundary days in the right buckets and puts horizon+90 outside", () => {
    const dueDays = [
      "2026-10-01", // offset 0
      "2026-10-30", // offset 29
      "2026-10-31", // offset 30
      "2026-11-29", // offset 59
      "2026-11-30", // offset 60
      "2026-12-29", // offset 89
      "2026-12-30", // offset 90: outside
    ];
    const result = computeCashForecast(
      data({
        receivables: dueDays.map((due, index) =>
          receivable({ id: `r-${index}`, label: `F-${index}`, dueDay: d(due) }),
        ),
      }),
      { signedTermDays: 30, baseDelayDays: 0, worstDelayDays: 0 },
    );
    const best = scenario(result, "BEST");
    const keys = new Map(best.lines.map((line) => [line.id, line.bucket]));
    expect(keys).toEqual(
      new Map([
        ["r-0", "D0_29"],
        ["r-1", "D0_29"],
        ["r-2", "D30_59"],
        ["r-3", "D30_59"],
        ["r-4", "D60_89"],
        ["r-5", "D60_89"],
        ["r-6", null],
      ]),
    );
    expect(best.buckets[0].constatedInflow).toEqual(dec("200"));
    expect(best.buckets[1].constatedInflow).toEqual(dec("200"));
    expect(best.buckets[2].constatedInflow).toEqual(dec("200"));
    expect(best.total.constatedInflow).toEqual(dec("600"));
    expect(best.total.beyondHorizon).toMatchObject({
      count: 1,
      constatedInflow: dec("100"),
    });
  });

  it("clamps past dates to the as-of day and flags overdue invoices and late signed work", () => {
    const result = computeCashForecast(
      data({
        receivables: [receivable({ id: "late", dueDay: d("2026-09-20") })],
        signedQuotes: [quote({ id: "late-quote", issueDay: d("2026-08-01") })],
      }),
      { signedTermDays: 30, baseDelayDays: 0, worstDelayDays: 0 },
    );
    const best = scenario(result, "BEST");
    const lateInvoice = best.lines.find((line) => line.id === "late")!;
    expect(lateInvoice).toMatchObject({ bucket: "D0_29", late: true });
    expect(toDateOnlyString(lateInvoice.expectedDay)).toBe("2026-10-01");

    const lateQuote = best.lines.find((line) => line.id === "late-quote")!;
    expect(lateQuote).toMatchObject({ bucket: "D0_29", late: true });
    expect(toDateOnlyString(lateQuote.expectedDay)).toBe("2026-10-01");
  });

  it("keeps invoices without a due date out of the buckets and reports them separately", () => {
    const result = computeCashForecast(
      data({
        receivables: [
          receivable({ id: "placed", dueDay: d("2026-10-10") }),
          receivable({ id: "unplaced", source: "IMPORTED", label: "Importée", dueDay: null }),
        ],
      }),
      overrides,
    );
    expect(result.unplaced).toEqual([
      {
        id: "unplaced",
        source: "IMPORTED",
        label: "Importée",
        amount: dec("100"),
        currency: "EUR",
      },
    ]);
    expect(scenario(result, "BASE").lines.map((line) => line.id)).toEqual(["placed"]);
  });

  it("expands recurring expenses, obligations and reserves across the horizon", () => {
    const result = computeCashForecast(
      data({
        businessExpenses: [
          expense({ id: "monthly", startDate: d("2026-10-05") }),
          expense({
            id: "quarterly",
            label: "Trimestriel",
            amount: dec("90"),
            frequency: "QUARTERLY",
            startDate: d("2026-10-20"),
          }),
          expense({
            id: "ended",
            label: "Terminé",
            startDate: d("2026-08-01"),
            endDate: d("2026-09-30"),
          }),
        ],
      }),
      overrides,
    );
    const base = scenario(result, "BASE");
    expect(base.lines.map((line) => [toDateOnlyString(line.expectedDay), line.amount.toFixed()])).toEqual([
      ["2026-10-05", "30"],
      ["2026-10-20", "90"],
      ["2026-11-05", "30"],
      ["2026-12-05", "30"],
    ]);
    expect(base.total.estimatedOutflow).toEqual(dec("180"));
  });

  it("never converts currencies and invents no currency without data", () => {
    const empty = computeCashForecast(data(), overrides);
    expect(empty.currencies).toEqual([]);
    expect(empty.unplaced).toEqual([]);

    const two = computeCashForecast(
      data({
        receivables: [receivable({ id: "eur", currency: "EUR" })],
        businessExpenses: [expense({ id: "usd", currency: "USD" })],
      }),
      overrides,
    );
    expect(two.currencies.map((item) => item.currency)).toEqual(["EUR", "USD"]);
    const usd = two.currencies[1];
    expect(usd.hasReceivables).toBe(false);
    expect(usd.hasExpenses).toBe(true);
    expect(usd.scenarios[0].total.constatedInflow).toEqual(dec("0"));
  });

  it("marks missing input categories and source flags without silent zeros", () => {
    const result = computeCashForecast(
      data({
        receivables: [
          receivable({ id: "m", source: "MANUAL" }),
          receivable({ id: "i", source: "IMPORTED", currency: "USD" }),
        ],
        signedQuotes: [quote()],
      }),
      overrides,
    );
    expect(result.flags).toEqual({
      manualReceivables: true,
      importedReceivables: true,
      signedQuotes: true,
    });
    const eur = result.currencies.find((item) => item.currency === "EUR")!;
    expect(eur).toMatchObject({ hasReceivables: true, hasSignedWork: true, hasExpenses: false });
  });

  it("is deterministic: the same inputs give identical results", () => {
    const first = computeCashForecast(baseData, overrides);
    const second = computeCashForecast(baseData, overrides);
    const summarize = (result: ReturnType<typeof computeCashForecast>) =>
      result.currencies.map((currency) => ({
        currency: currency.currency,
        scenarios: currency.scenarios.map((item) => ({
          scenario: item.scenario,
          buckets: item.buckets.map((bucket) => ({
            bucket: bucket.bucket,
            net: bucket.net.toFixed(),
            inflow: bucket.constatedInflow.plus(bucket.estimatedInflow).toFixed(),
            outflow: bucket.estimatedOutflow.toFixed(),
          })),
          lines: item.lines.map((line) => [
            line.id,
            toDateOnlyString(line.expectedDay),
            line.bucket,
            line.amount.toFixed(),
          ]),
        })),
      }));
    expect(summarize(first)).toEqual(summarize(second));
    expect(FORECAST_BUCKETS.map((bucket) => bucket.label)).toEqual([
      "J0–J29",
      "J30–J59",
      "J60–J89",
    ]);
  });

  it("exposes the scenario descriptions", async () => {
    const { SCENARIO_DESCRIPTIONS } = await import("./cash-forecast");
    expect(Object.keys(SCENARIO_DESCRIPTIONS)).toEqual(["BEST", "BASE", "WORST"]);
  });
});
