import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { TransactionType } from "@/modules/budget/domain";
import type { Currency } from "@/lib/money";
import {
  AFFORDABILITY_MONTH_COUNT,
  MAX_DEBT_RATIO_PERCENT,
  MIN_REMAINING_TO_LIVE,
  REMAINING_TO_LIVE_CURRENCY,
  affordabilityMonthWindow,
  assessLoanAffordability,
  buildAffordabilityMonths,
  loanDebtServiceForMonth,
  type AffordabilityMonth,
} from "./affordability";
import type { LoanSummary } from "./domain";

/** Fictitious values only: no real loan, lender or budget row reaches a fixture. */
function month(
  key: string,
  income: string,
  expenses: string,
  incomeRowCount = 1,
  expenseRowCount = 1,
): AffordabilityMonth {
  return {
    key,
    income: new Decimal(income),
    expenses: new Decimal(expenses),
    incomeRowCount,
    expenseRowCount,
  };
}

function completeMonths(
  overrides: Partial<AffordabilityMonth>[] = [],
): AffordabilityMonth[] {
  return [
    month("2026-09", "4000", "1500"),
    month("2026-10", "4000", "1500"),
    month("2026-11", "4000", "1500"),
  ].map((entry, index) => ({ ...entry, ...(overrides[index] ?? {}) }));
}

function assess(
  overrides: Partial<Parameters<typeof assessLoanAffordability>[0]> = {},
) {
  return assessLoanAffordability({
    currency: "EUR",
    months: completeMonths(),
    existingLoans: [],
    newInstalment: new Decimal("1154.79"),
    ...overrides,
  });
}

function tx(overrides: {
  type?: TransactionType;
  amount?: string;
  currency?: Currency;
  date?: Date;
  transferGroupId?: string | null;
} = {}) {
  return {
    type: overrides.type ?? "INCOME",
    amount: new Decimal(overrides.amount ?? "1000.00"),
    currency: overrides.currency ?? "EUR",
    operationDate: overrides.date ?? new Date(Date.UTC(2026, 8, 15)),
    transferGroupId: overrides.transferGroupId ?? null,
  };
}

function loan(overrides: Partial<LoanSummary> = {}): LoanSummary {
  return {
    id: "loan-1",
    label: "Prêt de test",
    lender: null,
    notes: null,
    purpose: "CONSUMER",
    currency: "EUR",
    initialPrincipal: new Decimal("1200.00"),
    annualRate: new Decimal("0"),
    termMonths: 4,
    startDate: null,
    firstDueDate: new Date(Date.UTC(2026, 0, 5)),
    paymentDay: null,
    interestOnlyMonths: 0,
    insuranceMode: "NONE",
    insuranceMonthlyAmount: null,
    insuranceRate: null,
    fees: null,
    propertyId: null,
    propertyName: null,
    endDate: null,
    legacyPropertyLoanId: null,
    recordedPaymentAmount: null,
    recordedInsuranceAmount: null,
    outstandingBalance: null,
    balanceAsOf: null,
    archived: false,
    archivedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
    ...overrides,
  };
}

describe("documented constants and window", () => {
  it("exports the single source of thresholds", () => {
    expect(AFFORDABILITY_MONTH_COUNT).toBe(3);
    expect(MAX_DEBT_RATIO_PERCENT.toFixed(0)).toBe("35");
    expect(MIN_REMAINING_TO_LIVE.toFixed(2)).toBe("1000.00");
    expect(REMAINING_TO_LIVE_CURRENCY).toBe("EUR");
  });

  it("selects the last three complete calendar months", () => {
    const window = affordabilityMonthWindow("2026-12");

    expect(window.keys).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(window.from.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(window.to.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("crosses the year boundary and rejects an invalid month key", () => {
    const window = affordabilityMonthWindow("2026-02");
    expect(window.keys).toEqual(["2025-11", "2025-12", "2026-01"]);
    expect(window.from.toISOString()).toBe("2025-11-01T00:00:00.000Z");
    expect(window.to.toISOString()).toBe("2026-02-01T00:00:00.000Z");

    expect(() => affordabilityMonthWindow("2026-13")).toThrow();
  });
});

describe("buildAffordabilityMonths", () => {
  const keys = ["2026-09", "2026-10", "2026-11"];

  it("reuses budget totals and excludes paired internal transfers", () => {
    const months = buildAffordabilityMonths({
      keys,
      currency: "EUR",
      transactions: [
        tx({ amount: "3000.00", date: new Date(Date.UTC(2026, 8, 1)) }),
        tx({
          type: "EXPENSE",
          amount: "-1200.00",
          date: new Date(Date.UTC(2026, 8, 10)),
        }),
        // Paired transfer legs: both excluded, whatever their sign.
        tx({
          type: "TRANSFER",
          amount: "-500.00",
          date: new Date(Date.UTC(2026, 8, 12)),
          transferGroupId: "group-1",
        }),
        tx({
          type: "TRANSFER",
          amount: "500.00",
          date: new Date(Date.UTC(2026, 8, 12)),
          transferGroupId: "group-1",
        }),
        // Single-leg transfers still count by their sign, like the budget totals.
        tx({
          type: "TRANSFER",
          amount: "-100.00",
          date: new Date(Date.UTC(2026, 9, 5)),
        }),
        tx({
          type: "TRANSFER",
          amount: "200.00",
          date: new Date(Date.UTC(2026, 9, 6)),
        }),
        // Negative income correction and positive expense refund in November.
        tx({ amount: "-50.00", date: new Date(Date.UTC(2026, 10, 2)) }),
        tx({
          type: "EXPENSE",
          amount: "30.00",
          date: new Date(Date.UTC(2026, 10, 3)),
        }),
        // Outside the requested window: ignored.
        tx({ amount: "9999.00", date: new Date(Date.UTC(2026, 11, 1)) }),
      ],
    });

    expect(months.map((entry) => entry.key)).toEqual(keys);

    expect(months[0]).toMatchObject({ incomeRowCount: 1, expenseRowCount: 1 });
    expect(months[0].income.toFixed(2)).toBe("3000.00");
    expect(months[0].expenses.toFixed(2)).toBe("1200.00");

    expect(months[1].income.toFixed(2)).toBe("200.00");
    expect(months[1].expenses.toFixed(2)).toBe("100.00");
    expect(months[1].incomeRowCount).toBe(1);
    expect(months[1].expenseRowCount).toBe(1);

    expect(months[2].income.toFixed(2)).toBe("-50.00");
    expect(months[2].expenses.toFixed(2)).toBe("-30.00");
    expect(months[2].incomeRowCount).toBe(1);
    expect(months[2].expenseRowCount).toBe(1);
  });

  it("reports a transfer-only month as no income and no expense data", () => {
    const [entry] = buildAffordabilityMonths({
      keys: ["2026-09"],
      currency: "EUR",
      transactions: [
        tx({
          type: "TRANSFER",
          amount: "1000.00",
          transferGroupId: "group-1",
        }),
        tx({
          type: "TRANSFER",
          amount: "-1000.00",
          transferGroupId: "group-1",
        }),
      ],
    });

    expect(entry.income.isZero()).toBe(true);
    expect(entry.expenses.isZero()).toBe(true);
    expect(entry.incomeRowCount).toBe(0);
    expect(entry.expenseRowCount).toBe(0);
  });

  it("rejects a transaction in another currency instead of mixing totals", () => {
    expect(() =>
      buildAffordabilityMonths({
        keys,
        currency: "EUR",
        transactions: [tx({ currency: "USD" })],
      }),
    ).toThrow(/Cannot mix/);
  });
});

describe("assessLoanAffordability — verdict boundaries", () => {
  const base = (income: string, expenses: string, instalment: string) =>
    assess({
      months: completeMonths([
        { income: new Decimal(income), expenses: new Decimal(expenses) },
        { income: new Decimal(income), expenses: new Decimal(expenses) },
        { income: new Decimal(income), expenses: new Decimal(expenses) },
      ]),
      newInstalment: new Decimal(instalment),
    });

  it("accepts a 34.99 % debt ratio", () => {
    const result = base("2000", "300", "699.80");

    expect(result.verdict).toBe("ACCEPTABLE");
    expect(result.debtRatioPercent?.toFixed(2)).toBe("34.99");
    expect(result.remainingToLive?.toFixed(2)).toBe("1000.20");
  });

  it("accepts exactly 35 % and a remaining-to-live exactly at the floor (both inclusive)", () => {
    const result = base("2000", "300", "700.00");

    expect(result.verdict).toBe("ACCEPTABLE");
    expect(result.debtRatioPercent?.toFixed(2)).toBe("35.00");
    expect(result.remainingToLive?.toFixed(2)).toBe("1000.00");
    expect(result.missing).toEqual([]);
  });

  it("refuses a 35.01 % debt ratio as risky", () => {
    const result = base("2000", "300", "700.20");

    expect(result.debtRatioPercent?.toFixed(2)).toBe("35.01");
    expect(result.verdict).toBe("RISKY");
  });

  it("marks ONE CENT below the remaining-to-live floor as tight", () => {
    const result = base("2000", "400.01", "600.00");

    expect(result.debtRatioPercent?.toFixed(2)).toBe("30.00");
    expect(result.remainingToLive?.toFixed(2)).toBe("999.99");
    expect(result.verdict).toBe("TIGHT");
  });

  it("keeps a remaining-to-live of zero tight and one cent below zero risky", () => {
    const zero = base("2000", "1400.00", "600.00");
    expect(zero.remainingToLive?.toFixed(2)).toBe("0.00");
    expect(zero.verdict).toBe("TIGHT");

    const negative = base("2000", "1400.01", "600.00");
    expect(negative.remainingToLive?.toFixed(2)).toBe("-0.01");
    expect(negative.verdict).toBe("RISKY");
  });

  it("marks a ratio above the cap risky even when the remaining-to-live is comfortable", () => {
    const result = base("10000", "1000", "3600.00");

    expect(result.debtRatioPercent?.toFixed(2)).toBe("36.00");
    expect(result.remainingToLive?.toFixed(2)).toBe("5400.00");
    expect(result.verdict).toBe("RISKY");
  });
});

describe("assessLoanAffordability — data quality", () => {
  it("refuses when no income is recorded and names every month", () => {
    const result = assess({
      months: completeMonths([
        { income: new Decimal(0), incomeRowCount: 0 },
        { income: new Decimal(0), incomeRowCount: 0 },
        { income: new Decimal(0), incomeRowCount: 0 },
      ]),
    });

    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.missing.join(" ")).toMatch(
      /septembre 2026, octobre 2026, novembre 2026/,
    );
    expect(result.inputs.income).toEqual({ value: null, source: "UNKNOWN" });
    expect(result.debtRatioPercent).toBeNull();
    expect(result.remainingToLive).toBeNull();
  });

  it("refuses with only one month of income and names the missing months", () => {
    const result = assess({
      months: completeMonths([
        {},
        { income: new Decimal(0), incomeRowCount: 0 },
        { income: new Decimal(0), incomeRowCount: 0 },
      ]),
    });

    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.missing.join(" ")).toMatch(/octobre 2026, novembre 2026/);
    expect(result.inputs.income.value).toBeNull();
    expect(result.inputs.realExpenses.value?.toFixed(2)).toBe("1500.00");
    expect(result.debtRatioPercent).toBeNull();
  });

  it("treats a month with only transfers as missing income data, not zero income", () => {
    const result = assess({
      months: completeMonths([
        {},
        {},
        { income: new Decimal(0), expenses: new Decimal(0), incomeRowCount: 0, expenseRowCount: 0 },
      ]),
    });

    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.missing.join(" ")).toMatch(/Revenus non enregistrés pour : novembre 2026/);
    expect(result.missing.join(" ")).toMatch(/Dépenses non enregistrées pour : novembre 2026/);
  });

  it("refuses a negative or zero average income", () => {
    const negative = assess({
      months: completeMonths([
        { income: new Decimal("-100") },
        { income: new Decimal("-100") },
        { income: new Decimal("-100") },
      ]),
    });
    expect(negative.verdict).toBe("INSUFFICIENT_DATA");
    expect(negative.missing.join(" ")).toMatch(/Revenus mensuels moyens non positifs/);
    expect(negative.inputs.income).toEqual({ value: null, source: "UNKNOWN" });

    const zero = assess({
      months: completeMonths([
        { income: new Decimal(0) },
        { income: new Decimal(0) },
        { income: new Decimal(0) },
      ]),
    });
    expect(zero.verdict).toBe("INSUFFICIENT_DATA");
    expect(zero.missing.join(" ")).toMatch(/Revenus mensuels moyens non positifs/);
  });

  it("refuses when one month has no expense data and keeps the ratio visible", () => {
    const result = assess({
      months: completeMonths([
        {},
        {},
        { expenses: new Decimal(0), expenseRowCount: 0 },
      ]),
    });

    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.missing.join(" ")).toMatch(/Dépenses non enregistrées pour : novembre 2026/);
    expect(result.inputs.realExpenses).toEqual({ value: null, source: "UNKNOWN" });
    expect(result.inputs.income.value?.toFixed(2)).toBe("4000.00");
    expect(result.debtRatioPercent?.toFixed(2)).toBe("28.87");
    expect(result.remainingToLive).toBeNull();
  });

  it("returns every input, its source and the documented thresholds", () => {
    const result = assess();

    expect(result.verdict).toBe("ACCEPTABLE");
    expect(result.window).toEqual({ startKey: "2026-09", endKey: "2026-11" });
    expect(result.inputs).toEqual({
      income: { value: new Decimal("4000"), source: "RECORDED" },
      realExpenses: { value: new Decimal("1500"), source: "RECORDED" },
      existingDebtService: { value: new Decimal(0), source: "RECORDED" },
      newInstalment: { value: new Decimal("1154.79"), source: "DERIVED" },
    });
    expect(result.thresholds.maxDebtRatioPercent.toFixed(2)).toBe("35.00");
    expect(result.thresholds.minRemainingToLive.toFixed(2)).toBe("1000.00");
    expect(result.thresholds.minRemainingToLiveCurrency).toBe("EUR");
    expect(result.thresholds.remainingFloorApplicable).toBe(true);
    expect(result.assumptions.length).toBeGreaterThan(0);
  });
});

describe("assessLoanAffordability — existing loans and currencies", () => {
  it("sums several existing loans, including their insurance", () => {
    const result = assess({
      existingLoans: [
        {
          loanId: "loan-1",
          label: "Prêt auto",
          status: "KNOWN",
          monthlyCost: new Decimal("300.00"),
          source: "DERIVED",
        },
        {
          loanId: "loan-2",
          label: "Prêt travaux",
          status: "KNOWN",
          monthlyCost: new Decimal("145.50"),
          source: "DERIVED",
        },
      ],
      newInstalment: new Decimal("354.50"),
    });

    expect(result.inputs.existingDebtService).toEqual({
      value: new Decimal("445.50"),
      source: "DERIVED",
    });
    expect(result.debtRatioPercent?.toFixed(2)).toBe("20.00");
    expect(result.verdict).toBe("ACCEPTABLE");
  });

  it("keeps a recorded settled loan at zero with source RECORDED", () => {
    const result = assess({
      existingLoans: [
        {
          loanId: "loan-1",
          label: "Prêt soldé",
          status: "KNOWN",
          monthlyCost: new Decimal(0),
          source: "RECORDED",
        },
      ],
    });

    expect(result.inputs.existingDebtService).toEqual({
      value: new Decimal(0),
      source: "RECORDED",
    });
  });

  it("makes the debt service unknown when one loan has no usable terms", () => {
    const result = assess({
      existingLoans: [
        {
          loanId: "loan-1",
          label: "Prêt auto",
          status: "KNOWN",
          monthlyCost: new Decimal("300.00"),
          source: "DERIVED",
        },
        {
          loanId: "loan-2",
          label: "Prêt sans taux",
          status: "UNKNOWN",
          missing: ["taux annuel"],
        },
      ],
    });

    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.inputs.existingDebtService).toEqual({ value: null, source: "UNKNOWN" });
    expect(result.missing.join(" ")).toMatch(/Prêt sans taux.*taux annuel/);
    expect(result.debtRatioPercent).toBeNull();
  });

  it("discloses loans in another currency as an assumption, never converted", () => {
    const result = assess({ excludedOtherCurrencyLoans: 2 });

    expect(result.assumptions.join(" ")).toMatch(/2 prêts actifs dans une autre devise/);
  });

  it("refuses a currency without a documented remaining-to-live floor", () => {
    const result = assess({ currency: "USD" });

    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.missing.join(" ")).toMatch(/Seuil de reste à vivre indisponible pour USD/);
    expect(result.thresholds.remainingFloorApplicable).toBe(false);
    expect(result.thresholds.minRemainingToLiveCurrency).toBe("EUR");
    expect(result.debtRatioPercent?.toFixed(2)).toBe("28.87");
    expect(result.remainingToLive?.toFixed(2)).toBe("1345.21");
  });

  it("rejects a month list that is not three complete months", () => {
    expect(() => assess({ months: completeMonths().slice(0, 2) })).toThrow(RangeError);
  });
});

describe("loanDebtServiceForMonth", () => {
  it("takes the period due in the month, interest + principal + insurance included", () => {
    const result = loanDebtServiceForMonth(loan(), "2026-02");

    expect(result).toMatchObject({ status: "KNOWN", source: "DERIVED" });
    if (result.status === "KNOWN") {
      expect(result.monthlyCost.toFixed(2)).toBe("300.00");
    }
  });

  it("uses the lower interest-only instalment during a deferral", () => {
    const result = loanDebtServiceForMonth(
      loan({
        initialPrincipal: new Decimal("12000.00"),
        annualRate: new Decimal("3"),
        termMonths: 12,
        interestOnlyMonths: 2,
      }),
      "2026-02",
    );

    expect(result.status).toBe("KNOWN");
    if (result.status === "KNOWN") {
      expect(result.monthlyCost.toFixed(2)).toBe("30.00");
    }
  });

  it("contributes zero when the loan has no period that month (not started or ended)", () => {
    for (const key of ["2025-12", "2026-05"]) {
      const result = loanDebtServiceForMonth(loan(), key);
      expect(result.status).toBe("KNOWN");
      if (result.status === "KNOWN") {
        expect(result.monthlyCost.toFixed(2)).toBe("0.00");
        expect(result.source).toBe("DERIVED");
      }
    }
  });

  it("treats a recorded zero snapshot balance as settled (recorded zero)", () => {
    const result = loanDebtServiceForMonth(
      loan({
        outstandingBalance: new Decimal("0.00"),
        balanceAsOf: new Date(Date.UTC(2026, 1, 1)),
      }),
      "2026-02",
    );

    expect(result).toMatchObject({ status: "KNOWN", source: "RECORDED" });
    if (result.status === "KNOWN") {
      expect(result.monthlyCost.toFixed(2)).toBe("0.00");
    }
  });

  it("uses recorded payment and insurance when no schedule is usable (migrated property loan)", () => {
    const result = loanDebtServiceForMonth(
      loan({
        firstDueDate: null,
        annualRate: null,
        termMonths: null,
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: new Decimal("45.00"),
        recordedPaymentAmount: new Decimal("1250.00"),
        recordedInsuranceAmount: new Decimal("45.00"),
      }),
      "2026-02",
    );

    expect(result).toMatchObject({ status: "KNOWN", source: "RECORDED" });
    if (result.status === "KNOWN") {
      expect(result.monthlyCost.toFixed(2)).toBe("1295.00");
    }
  });

  it("sums a recorded payment alone and stays unknown when no recorded value exists", () => {
    const paymentOnly = loanDebtServiceForMonth(
      loan({
        firstDueDate: null,
        recordedPaymentAmount: new Decimal("1250.00"),
        recordedInsuranceAmount: null,
      }),
      "2026-02",
    );
    expect(paymentOnly.status).toBe("KNOWN");
    if (paymentOnly.status === "KNOWN") {
      expect(paymentOnly.monthlyCost.toFixed(2)).toBe("1250.00");
      expect(paymentOnly.source).toBe("RECORDED");
    }

    const nothingRecorded = loanDebtServiceForMonth(
      loan({ firstDueDate: null }),
      "2026-02",
    );
    expect(nothingRecorded.status).toBe("UNKNOWN");
  });

  it("reports a loan without usable terms as unknown with what is missing", () => {
    const noRate = loanDebtServiceForMonth(loan({ annualRate: null }), "2026-02");
    expect(noRate).toMatchObject({ status: "UNKNOWN" });
    if (noRate.status === "UNKNOWN") {
      expect(noRate.missing).toContain("taux annuel");
    }

    const noInsurance = loanDebtServiceForMonth(
      loan({ insuranceMode: null }),
      "2026-02",
    );
    expect(noInsurance.status).toBe("UNKNOWN");

    const invalid = loanDebtServiceForMonth(loan({ termMonths: 0 }), "2026-02");
    expect(invalid.status).toBe("UNKNOWN");
    if (invalid.status === "UNKNOWN") {
      expect(invalid.missing.length).toBeGreaterThan(0);
    }
  });
});
