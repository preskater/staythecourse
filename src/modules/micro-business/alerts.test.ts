import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { AlertRuleConfig } from "@/modules/alerts/domain";
import {
  evaluateClientConcentration,
  evaluateOverdueInvoice,
  evaluatePaymentDelayPattern,
  evaluateRunwayDeterioration,
  evaluateUpcomingObligation,
} from "./alerts";
import { computeCashForecast, type CashForecastData, type ForecastReceivable } from "./cash-forecast";
import type { BusinessExpenseRecord } from "./expenses";

const d = parseDateOnly;
const dec = (value: string) => new Decimal(value);
const AS_OF = d("2026-10-01");

function rule(overrides: Partial<AlertRuleConfig> = {}): AlertRuleConfig {
  return {
    kind: "OVERDUE_INVOICE",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: null,
    ...overrides,
  };
}

function receivable(overrides: Partial<ForecastReceivable> = {}): ForecastReceivable {
  return {
    id: "r-1",
    source: "MANUAL",
    label: "Facture Refonte — Studio Lumen du 2026-08-15",
    amount: dec("100.00"),
    currency: "EUR",
    dueDay: d("2026-09-20"),
    clientKey: "client:c-1",
    clientName: "Studio Lumen",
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

function forecastData(overrides: Partial<CashForecastData> = {}): CashForecastData {
  return {
    asOf: AS_OF,
    receivables: [],
    signedQuotes: [],
    businessExpenses: [],
    historyDelays: [],
    ...overrides,
  };
}

describe("evaluateOverdueInvoice", () => {
  it("alerts on manual and imported receivables past due, with grace and missing due dates respected", () => {
    const receivables = [
      receivable({ id: "manual-late", dueDay: d("2026-09-20") }), // 11 days late
      receivable({
        id: "imported-today",
        source: "IMPORTED",
        label: "Facture importée F-2",
        dueDay: d("2026-10-01"),
        clientName: null,
      }), // due today: not late
      receivable({
        id: "imported-late",
        source: "IMPORTED",
        label: "Facture importée F-3",
        dueDay: d("2026-09-28"),
        clientName: "Client Importé",
      }), // 3 days late
      receivable({ id: "no-due", dueDay: null }),
    ];

    const candidates = evaluateOverdueInvoice(receivables, rule({ thresholdDays: 0 }), { asOf: AS_OF });
    expect(candidates.map((item) => item.fingerprint)).toEqual([
      "overdue-invoice:manual:manual-late",
      "overdue-invoice:imported:imported-late",
    ]);
    expect(candidates[0]).toEqual({
      kind: "OVERDUE_INVOICE",
      fingerprint: "overdue-invoice:manual:manual-late",
      inputs: {
        invoiceId: "manual-late",
        source: "MANUAL",
        reference: "Facture Refonte — Studio Lumen du 2026-08-15",
        clientName: "Studio Lumen",
        currency: "EUR",
        outstanding: "100",
        dueDate: "2026-09-20",
        daysLate: "11",
        thresholdDays: "0",
      },
    });
    expect(candidates[1].inputs).toMatchObject({
      source: "IMPORTED",
      daysLate: "3",
      clientName: "Client Importé",
    });

    // Grace of 3 days: the invoice exactly 3 days late is not alerted (strictly more).
    const withGrace = evaluateOverdueInvoice(receivables, rule({ thresholdDays: 3 }), { asOf: AS_OF });
    expect(withGrace.map((item) => item.inputs.invoiceId)).toEqual(["manual-late"]);

    expect(evaluateOverdueInvoice(receivables, rule({ enabled: false }), { asOf: AS_OF })).toEqual([]);
    expect(evaluateOverdueInvoice([], rule(), { asOf: AS_OF })).toEqual([]);
  });
});

describe("evaluatePaymentDelayPattern", () => {
  it("stays quiet below three settled invoices and when the rounded mean is below the threshold", () => {
    expect(evaluatePaymentDelayPattern([20, 20], rule({ thresholdDays: 15 }))).toEqual([]);
    expect(evaluatePaymentDelayPattern([], rule({ thresholdDays: 1 }))).toEqual([]);
    expect(evaluatePaymentDelayPattern([10, 14, 15], rule({ thresholdDays: 14 }))).toEqual([]);
  });

  it("alerts when the rounded mean reaches the threshold and reports the observed mean", () => {
    const candidates = evaluatePaymentDelayPattern([10, 10, 15], rule({ thresholdDays: 12 }));
    expect(candidates).toEqual([
      {
        kind: "PAYMENT_DELAY_PATTERN",
        fingerprint: "payment-delay-pattern",
        inputs: { sampleCount: "3", meanDelayDays: "12", thresholdDays: "12" },
      },
    ]);
    expect(evaluatePaymentDelayPattern([10, 10, 15], rule({ thresholdDays: 13 }))).toEqual([]);
    expect(evaluatePaymentDelayPattern([10, 20, 30], rule({ enabled: false, thresholdDays: 1 }))).toEqual([]);
  });
});

describe("evaluateClientConcentration", () => {
  it("computes the largest client's share of outstanding receivables per currency", () => {
    const receivables = [
      receivable({ id: "a1", clientKey: "client:a", clientName: "Alpha", amount: dec("20.00") }),
      receivable({
        id: "a2",
        source: "IMPORTED",
        clientKey: "client:a",
        clientName: "Alpha",
        amount: dec("40.00"),
      }),
      receivable({ id: "b1", clientKey: "client:b", clientName: "Beta", amount: dec("40.00") }),
      receivable({
        id: "usd-1",
        currency: "USD",
        clientKey: "client:a",
        clientName: "Alpha",
        amount: dec("100.00"),
      }),
    ];

    const candidates = evaluateClientConcentration(
      receivables,
      rule({ kind: "CLIENT_CONCENTRATION", thresholdPercent: dec("50") }),
    );
    expect(candidates).toEqual([
      {
        kind: "CLIENT_CONCENTRATION",
        fingerprint: "client-concentration:EUR:client:a",
        inputs: {
          currency: "EUR",
          clientName: "Alpha",
          sharePercent: "60.00",
          largestAmount: "60",
          totalOutstanding: "100",
          clientCount: "2",
          thresholdPercent: "50",
        },
      },
    ]);

    // Equal to the threshold fires; strictly above does not.
    expect(
      evaluateClientConcentration(
        receivables,
        rule({ kind: "CLIENT_CONCENTRATION", thresholdPercent: dec("60") }),
      ),
    ).toHaveLength(1);
    expect(
      evaluateClientConcentration(
        receivables,
        rule({ kind: "CLIENT_CONCENTRATION", thresholdPercent: dec("60.01") }),
      ),
    ).toEqual([]);
  });

  it("needs at least two known clients, excludes unknown clients and breaks ties deterministically", () => {
    const single = [receivable({ id: "a", clientKey: "client:a", clientName: "Alpha" })];
    expect(
      evaluateClientConcentration(single, rule({ kind: "CLIENT_CONCENTRATION", thresholdPercent: dec("50") })),
    ).toEqual([]);

    const withUnknown = [
      receivable({ id: "a", clientKey: "client:a", clientName: "Alpha", amount: dec("60") }),
      receivable({ id: "b", clientKey: "client:b", clientName: "Beta", amount: dec("40") }),
      receivable({ id: "u", clientKey: null, clientName: null, amount: dec("500") }),
    ];
    const excluded = evaluateClientConcentration(
      withUnknown,
      rule({ kind: "CLIENT_CONCENTRATION", thresholdPercent: dec("50") }),
    );
    expect(excluded[0].inputs).toMatchObject({
      clientName: "Alpha",
      sharePercent: "60.00",
      totalOutstanding: "100",
    });

    const tie = [
      receivable({ id: "b", clientKey: "client:b", clientName: "Beta", amount: dec("50") }),
      receivable({ id: "a", clientKey: "client:a", clientName: "Alpha", amount: dec("50") }),
    ];
    const tied = evaluateClientConcentration(
      tie,
      rule({ kind: "CLIENT_CONCENTRATION", thresholdPercent: dec("50") }),
    );
    expect(tied[0].fingerprint).toBe("client-concentration:EUR:client:a");
    expect(tied[0].inputs.sharePercent).toBe("50.00");
  });

  it("stays quiet without receivables or when disabled", () => {
    expect(
      evaluateClientConcentration([], rule({ kind: "CLIENT_CONCENTRATION", thresholdPercent: dec("50") })),
    ).toEqual([]);
    expect(
      evaluateClientConcentration(
        [
          receivable({ id: "a", clientKey: "client:a", amount: dec("60") }),
          receivable({ id: "b", clientKey: "client:b", amount: dec("40") }),
        ],
        rule({ kind: "CLIENT_CONCENTRATION", enabled: false, thresholdPercent: dec("50") }),
      ),
    ).toEqual([]);
  });
});

describe("evaluateRunwayDeterioration", () => {
  const data = forecastData({
    receivables: [receivable({ id: "inv", dueDay: d("2026-10-15"), amount: dec("30") })],
    businessExpenses: [expense({ id: "rent", startDate: d("2026-10-05"), amount: dec("30") })],
  });
  const forecast = computeCashForecast(data, {
    signedTermDays: 30,
    baseDelayDays: 0,
    worstDelayDays: 0,
  });
  // 30 EUR expected inflow over the horizon vs 90 EUR planned outflows -> 30 covered days.

  it("alerts when the base 90-day coverage in days is strictly below the threshold", () => {
    const candidates = evaluateRunwayDeterioration(
      forecast,
      rule({ kind: "RUNWAY_DETERIORATION", thresholdDays: 31 }),
    );
    expect(candidates).toEqual([
      {
        kind: "RUNWAY_DETERIORATION",
        fingerprint: "runway-deterioration:EUR",
        inputs: {
          currency: "EUR",
          horizonDays: "90",
          inflows: "30",
          outflows: "90",
          runwayDays: "30.0",
          thresholdDays: "31",
        },
      },
    ]);

    expect(
      evaluateRunwayDeterioration(forecast, rule({ kind: "RUNWAY_DETERIORATION", thresholdDays: 30 })),
    ).toEqual([]);
    expect(
      evaluateRunwayDeterioration(
        forecast,
        rule({ kind: "RUNWAY_DETERIORATION", enabled: false, thresholdDays: 1 }),
      ),
    ).toEqual([]);
  });

  it("stays quiet for a currency without planned outflows and alerts zero-inflow currencies", () => {
    const noExpenses = computeCashForecast(
      forecastData({ receivables: [receivable({ amount: dec("1000") })] }),
      { signedTermDays: 30, baseDelayDays: 0, worstDelayDays: 0 },
    );
    expect(
      evaluateRunwayDeterioration(noExpenses, rule({ kind: "RUNWAY_DETERIORATION", thresholdDays: 30 })),
    ).toEqual([]);

    const zeroInflow = computeCashForecast(
      forecastData({ businessExpenses: [expense({ id: "only-out", amount: dec("10"), startDate: d("2026-10-05") })] }),
      { signedTermDays: 30, baseDelayDays: 0, worstDelayDays: 0 },
    );
    const alerts = evaluateRunwayDeterioration(
      zeroInflow,
      rule({ kind: "RUNWAY_DETERIORATION", thresholdDays: 1 }),
    );
    expect(alerts[0].inputs).toMatchObject({ inflows: "0", runwayDays: "0.0" });
  });
});

describe("evaluateUpcomingObligation", () => {
  const expenses = [
    expense({ id: "today", label: "Aujourd'hui", kind: "OBLIGATION", startDate: d("2026-10-01"), amount: dec("50") }),
    expense({ id: "soon", label: "Bientôt", kind: "EXPENSE", startDate: d("2026-10-05"), amount: dec("30") }),
    expense({ id: "edge", label: "Bord", kind: "RESERVE", startDate: d("2026-10-15"), amount: dec("20") }),
    expense({ id: "after", label: "Après", startDate: d("2026-10-16") }),
  ];

  it("reports occurrences from the as-of day through the look-ahead inclusive, for every kind", () => {
    const candidates = evaluateUpcomingObligation(
      expenses,
      rule({ kind: "UPCOMING_OBLIGATION", thresholdDays: 14 }),
      { asOf: AS_OF },
    );
    expect(candidates.map((item) => [item.inputs.expenseId, item.inputs.dueDate, item.inputs.daysUntil])).toEqual([
      ["today", "2026-10-01", "0"],
      ["soon", "2026-10-05", "4"],
      ["edge", "2026-10-15", "14"],
    ]);
    expect(candidates[0]).toMatchObject({
      kind: "UPCOMING_OBLIGATION",
      fingerprint: "upcoming-obligation:today:2026-10-01",
      inputs: {
        label: "Aujourd'hui",
        kind: "OBLIGATION",
        currency: "EUR",
        amount: "50",
        thresholdDays: "14",
      },
    });
    expect(candidates.map((item) => item.inputs.kind)).toEqual([
      "OBLIGATION",
      "EXPENSE",
      "RESERVE",
    ]);
  });

  it("handles a zero-day look-ahead, ignores past occurrences and stays quiet without expenses", () => {
    const todayOnly = evaluateUpcomingObligation(
      expenses,
      rule({ kind: "UPCOMING_OBLIGATION", thresholdDays: 0 }),
      { asOf: AS_OF },
    );
    expect(todayOnly.map((item) => item.inputs.expenseId)).toEqual(["today"]);

    const pastOnly = [
      expense({ id: "past", startDate: d("2026-08-01"), endDate: d("2026-09-30") }),
    ];
    expect(
      evaluateUpcomingObligation(
        pastOnly,
        rule({ kind: "UPCOMING_OBLIGATION", thresholdDays: 14 }),
        { asOf: AS_OF },
      ),
    ).toEqual([]);

    expect(
      evaluateUpcomingObligation(
        expenses,
        rule({ kind: "UPCOMING_OBLIGATION", enabled: false, thresholdDays: 14 }),
        { asOf: AS_OF },
      ),
    ).toEqual([]);
    expect(
      evaluateUpcomingObligation([], rule({ kind: "UPCOMING_OBLIGATION" }), { asOf: AS_OF }),
    ).toEqual([]);
  });
});
