import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { nonPlainPaths } from "@/invariants/helpers";
import {
  assessLoanAffordability,
  type AffordabilityMonth,
} from "./affordability";
import { amortiseLoan } from "./amortisation";
import {
  serializeAffordabilityAssessment,
  serializeLoanSimulationResult,
} from "./loan-simulation-contract";
import { loanSimulationInputSchema, toLoanFormPrefill, toLoanTerms } from "./simulation";

/** Fictitious values only; the reference fixture of M21-02. */
const VALID = {
  initialPrincipal: "200 000,00",
  currency: "EUR",
  annualRate: "3,45 %",
  termValue: "240",
  termUnit: "MONTHS",
  firstDueMonth: "2026-02",
  paymentDay: "5",
  interestOnlyMonths: "0",
  insuranceMode: "NONE",
  insuranceMonthlyAmount: "",
  insuranceRate: "",
  fees: "0",
  lender: "",
  purpose: "MORTGAGE",
  propertyId: "",
};

function assumeCompleteMonths(): AffordabilityMonth[] {
  return ["2026-09", "2026-10", "2026-11"].map((key) => ({
    key,
    income: new Decimal("4000.00"),
    expenses: new Decimal("1500.00"),
    incomeRowCount: 1,
    expenseRowCount: 1,
  }));
}

function simulate(overrides: Record<string, unknown> = {}) {
  const parsed = loanSimulationInputSchema.safeParse({ ...VALID, ...overrides });
  if (!parsed.success) {
    throw new Error(`fixture invalid: ${parsed.error.message}`);
  }
  const terms = toLoanTerms(parsed.data);
  const schedule = amortiseLoan(terms);
  const firstInsurance = schedule.periods[0]?.insurance ?? new Decimal(0);
  const affordability = assessLoanAffordability({
    currency: terms.currency,
    months: assumeCompleteMonths(),
    existingLoans: [],
    newInstalment: schedule.totals.monthlyPayment.plus(firstInsurance),
  });
  return serializeLoanSimulationResult({
    terms,
    schedule,
    prefill: toLoanFormPrefill(terms, parsed.data),
    affordability,
  });
}

function sum(values: string[]): Decimal {
  return values.reduce((total, value) => total.plus(value), new Decimal(0));
}

const AMOUNT = /^-?\d+\.\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

describe("serializeLoanSimulationResult", () => {
  it("serialises the reference fixture: summary, year subtotals and last row agree", () => {
    const result = simulate();

    expect(result.currency).toBe("EUR");
    expect(result.monthlyPayment).toBe("1154.79");
    expect(result.monthlyInsurance).toBe("0.00");
    expect(result.monthlyPaymentWithInsurance).toBe("1154.79");
    expect(result.insuranceVaries).toBe(false);
    expect(result.totalInterest).toBe("77148.73");
    expect(result.totalInsurance).toBe("0.00");
    expect(result.totalFees).toBe("0.00");
    expect(result.totalCost).toBe("77148.73");
    expect(result.effectiveAnnualRate).toBe("3.5051");
    expect(result.termMonths).toBe(240);
    expect(result.deferredMonths).toBe(0);
    expect(result.endDate).toMatch(DATE);

    const periods = result.years.flatMap((group) => group.periods);
    expect(periods).toHaveLength(240);
    expect(periods[periods.length - 1].closingBalance).toBe("0.00");
    expect(periods[periods.length - 1].dueDate).toBe(result.endDate);
    expect(result.years[0]).toMatchObject({ year: 2026 });
    expect(result.years[0].periods).toHaveLength(11);

    expect(sum(result.years.map((group) => group.subtotals.interest)).toFixed(2)).toBe(
      result.totalInterest,
    );
    expect(sum(result.years.map((group) => group.subtotals.principal)).toFixed(2)).toBe(
      "200000.00",
    );
    expect(sum(result.years.map((group) => group.subtotals.insurance)).toFixed(2)).toBe(
      result.totalInsurance,
    );
    expect(sum(result.years.map((group) => group.subtotals.totalPayment)).toFixed(2)).toBe(
      new Decimal("200000.00")
        .plus(result.totalInterest)
        .plus(result.totalInsurance)
        .toFixed(2),
    );

    for (const period of periods) {
      expect(period.dueDate).toMatch(DATE);
      expect(period.openingBalance).toMatch(AMOUNT);
      expect(period.interest).toMatch(AMOUNT);
      expect(period.principal).toMatch(AMOUNT);
      expect(period.insurance).toMatch(AMOUNT);
      expect(period.totalPayment).toMatch(AMOUNT);
      expect(period.closingBalance).toMatch(AMOUNT);
    }
  });

  it("includes fixed insurance and fees in the monthly payment and total cost", () => {
    const result = simulate({
      initialPrincipal: "25 000,00",
      annualRate: "6,9 %",
      termValue: "60",
      firstDueMonth: "2026-01",
      paymentDay: "5",
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: "25,00",
      fees: "250,00",
    });

    expect(result.monthlyPayment).toBe("493.85");
    expect(result.monthlyInsurance).toBe("25.00");
    expect(result.monthlyPaymentWithInsurance).toBe("518.85");
    expect(result.insuranceVaries).toBe(false);
    expect(result.totalInterest).toBe("4631.10");
    expect(result.totalInsurance).toBe("1500.00");
    expect(result.totalFees).toBe("250.00");
    expect(result.totalCost).toBe("6381.10");
    expect(result.effectiveAnnualRate).toBe("9.8396");
  });

  it("flags a decreasing-balance insurance and uses the first-month premium in the summary", () => {
    const result = simulate({
      initialPrincipal: "25 000,00",
      annualRate: "6,9 %",
      termValue: "60",
      firstDueMonth: "2026-01",
      paymentDay: "5",
      insuranceMode: "RATE_OF_BALANCE",
      insuranceRate: "0,36 %",
    });

    expect(result.monthlyPayment).toBe("493.85");
    expect(result.monthlyInsurance).toBe("7.50");
    expect(result.monthlyPaymentWithInsurance).toBe("501.35");
    expect(result.insuranceVaries).toBe(true);
    const lastYear = result.years[result.years.length - 1];
    expect(lastYear.periods[lastYear.periods.length - 1].insurance).toBe("0.15");
  });

  it("keeps the interest-only deferral in the schedule", () => {
    const result = simulate({
      initialPrincipal: "12 000,00",
      annualRate: "3 %",
      termValue: "12",
      firstDueMonth: "2026-01",
      insuranceMode: "NONE",
      interestOnlyMonths: "2",
    });

    expect(result.deferredMonths).toBe(2);
    const periods = result.years.flatMap((group) => group.periods);
    expect(periods).toHaveLength(12);
    expect(periods[0].interestOnly).toBe(true);
    expect(periods[0].principal).toBe("0.00");
    expect(periods[1].interestOnly).toBe(true);
    expect(periods[2].interestOnly).toBe(false);
    expect(periods[11].closingBalance).toBe("0.00");
  });

  it("reports an unavailable TAEG as null rather than zero", () => {
    const result = simulate({
      initialPrincipal: "1 000,00",
      annualRate: "3 %",
      termValue: "12",
      firstDueMonth: "2026-01",
      fees: "1 000,00",
    });

    expect(result.effectiveAnnualRate).toBeNull();
    expect(result.totalFees).toBe("1000.00");
  });

  it("serialises the affordability verdict, inputs, sources and thresholds as plain strings", () => {
    const result = simulate();

    expect(result.affordability.verdict).toBe("ACCEPTABLE");
    expect(result.affordability.currency).toBe("EUR");
    expect(result.affordability.debtRatioPercent).toBe("28.87");
    expect(result.affordability.remainingToLive).toBe("1345.21");
    expect(result.affordability.inputs).toEqual({
      income: { value: "4000.00", source: "RECORDED" },
      realExpenses: { value: "1500.00", source: "RECORDED" },
      existingDebtService: { value: "0.00", source: "RECORDED" },
      newInstalment: { value: "1154.79", source: "DERIVED" },
    });
    expect(result.affordability.window).toEqual({
      startKey: "2026-09",
      endKey: "2026-11",
    });
    expect(result.affordability.months).toHaveLength(3);
    expect(result.affordability.thresholds).toEqual({
      maxDebtRatioPercent: "35.00",
      minRemainingToLive: "1000.00",
      minRemainingToLiveCurrency: "EUR",
      remainingFloorApplicable: true,
    });
    expect(result.affordability.missing).toEqual([]);
    expect(result.affordability.assumptions.length).toBeGreaterThan(0);
  });

  it("serialises a missing month as null and rounds the display percentage half-up", () => {
    const missing = assessLoanAffordability({
      currency: "EUR",
      months: [
        {
          key: "2026-09",
          income: new Decimal("3000"),
          expenses: new Decimal("1000"),
          incomeRowCount: 1,
          expenseRowCount: 1,
        },
        {
          key: "2026-10",
          income: new Decimal("3000"),
          expenses: new Decimal("1000"),
          incomeRowCount: 1,
          expenseRowCount: 1,
        },
        {
          key: "2026-11",
          income: new Decimal(0),
          expenses: new Decimal("1000"),
          incomeRowCount: 0,
          expenseRowCount: 1,
        },
      ],
      existingLoans: [],
      newInstalment: new Decimal("500"),
    });
    const serialized = serializeAffordabilityAssessment(missing);

    expect(serialized.verdict).toBe("INSUFFICIENT_DATA");
    expect(serialized.inputs.income).toEqual({ value: null, source: "UNKNOWN" });
    expect(serialized.months[2]).toEqual({
      key: "2026-11",
      income: null,
      expenses: "1000.00",
    });
    expect(serialized.debtRatioPercent).toBeNull();
    expect(serialized.remainingToLive).toBeNull();
    expect(serialized.missing.length).toBeGreaterThan(0);

    const repeating = assessLoanAffordability({
      currency: "EUR",
      months: assumeCompleteMonths().map((month) => ({
        ...month,
        income: new Decimal("3000"),
        expenses: new Decimal("1000"),
      })),
      existingLoans: [],
      newInstalment: new Decimal("2000"),
    });
    expect(serializeAffordabilityAssessment(repeating).debtRatioPercent).toBe("66.67");
  });

  it("serialises an unavailable verdict with nulls and the missing items", () => {
    const result = simulate({ currency: "USD" });

    expect(result.affordability.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.affordability.debtRatioPercent).not.toBeNull();
    expect(result.affordability.remainingToLive).not.toBeNull();
    expect(result.affordability.thresholds.remainingFloorApplicable).toBe(false);
    expect(result.affordability.missing.join(" ")).toMatch(/USD/);
  });

  it("is plain data: no Decimal or Date crosses the boundary and JSON round-trips", () => {
    const result = simulate({
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: "25,00",
      fees: "250,00",
    });

    expect(nonPlainPaths(result)).toEqual([]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(typeof result.loanForm.initialPrincipal).toBe("string");
    expect(result.loanForm.id).toBe("");
    expect(typeof result.loanForm.annualRate).toBe("string");
    expect(Object.values(result.loanForm).every((value) => typeof value === "string")).toBe(true);
  });
});
