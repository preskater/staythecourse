import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  firstDueDateOf,
  loanSimulationInputSchema,
  simulationFieldName,
  termMonthsOf,
  toLoanFormPrefill,
  toLoanTerms,
} from "./simulation";

/** Fictitious values only: no real loan or lender ever reaches a fixture. */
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

function parse(overrides: Record<string, unknown> = {}) {
  return loanSimulationInputSchema.safeParse({ ...VALID, ...overrides });
}

function fieldsOf(result: ReturnType<typeof parse>): string[] {
  return result.success ? [] : result.error.issues.map((issue) => String(issue.path[0]));
}

function termsOf(overrides: Record<string, unknown> = {}) {
  const parsed = parse(overrides);
  if (!parsed.success) {
    throw new Error(`fixture invalid: ${parsed.error.message}`);
  }
  return toLoanTerms(parsed.data);
}

describe("loanSimulationInputSchema", () => {
  it("parses French decimals and rates into exact engine terms", () => {
    const parsed = parse();

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      return;
    }

    expect(parsed.data.initialPrincipal.toFixed(2)).toBe("200000.00");
    expect(parsed.data.annualRate.toFixed(4)).toBe("3.4500");
    expect(parsed.data.fees.toFixed(2)).toBe("0.00");
    expect(parsed.data.paymentDay).toBe(5);
    expect(parsed.data.interestOnlyMonths).toBe(0);
    expect(parsed.data.lender).toBeNull();
    expect(parsed.data.propertyId).toBeNull();

    const terms = toLoanTerms(parsed.data);
    expect(terms.termMonths).toBe(240);
    expect(terms.firstDueDate.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(terms.paymentDay).toBe(5);
    expect(terms.fees.toFixed(2)).toBe("0.00");
  });

  it("converts a term expressed in years", () => {
    expect(termMonthsOf(20, "YEARS")).toBe(240);
    expect(termMonthsOf(20, "MONTHS")).toBe(20);
    expect(termsOf({ termValue: "20", termUnit: "YEARS" }).termMonths).toBe(240);
  });

  it("maps engine field names back to the form's field names", () => {
    expect(simulationFieldName("termMonths")).toBe("termValue");
    expect(simulationFieldName("firstDueDate")).toBe("firstDueMonth");
    expect(simulationFieldName("initialPrincipal")).toBe("initialPrincipal");
  });

  it("defaults the payment day to 1, the deferral to 0 and the unit to months", () => {
    const parsed = parse({
      termValue: "24",
      termUnit: undefined,
      paymentDay: "",
      interestOnlyMonths: "",
      insuranceMode: undefined,
      purpose: undefined,
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.termUnit).toBe("MONTHS");
      expect(parsed.data.paymentDay).toBe(1);
      expect(parsed.data.interestOnlyMonths).toBe(0);
      expect(parsed.data.insuranceMode).toBe("NONE");
      expect(parsed.data.purpose).toBe("OTHER");
    }
  });

  it("rejects a missing or impossible amount and an unsupported currency", () => {
    expect(fieldsOf(parse({ initialPrincipal: "" }))).toContain("initialPrincipal");
    expect(fieldsOf(parse({ initialPrincipal: "0" }))).toContain("initialPrincipal");
    expect(fieldsOf(parse({ initialPrincipal: "-100" }))).toContain("initialPrincipal");
    expect(fieldsOf(parse({ currency: "JPY" }))).toContain("currency");
  });

  it("rejects a missing or out-of-range rate instead of assuming zero", () => {
    expect(fieldsOf(parse({ annualRate: "" }))).toContain("annualRate");
    expect(fieldsOf(parse({ annualRate: "-1" }))).toContain("annualRate");
    expect(fieldsOf(parse({ annualRate: "100.01" }))).toContain("annualRate");
  });

  it("rejects a missing term, a term above the engine cap and non-integers", () => {
    expect(fieldsOf(parse({ termValue: "" }))).toContain("termValue");
    expect(fieldsOf(parse({ termValue: "0" }))).toContain("termValue");
    expect(fieldsOf(parse({ termValue: "601", termUnit: "MONTHS" }))).toContain("termValue");
    expect(fieldsOf(parse({ termValue: "51", termUnit: "YEARS" }))).toContain("termValue");
    expect(fieldsOf(parse({ termValue: "12.5" }))).toContain("termValue");
    expect(parse({ termValue: "50", termUnit: "YEARS" }).success).toBe(true);
  });

  it("rejects an invalid first due month or payment day", () => {
    expect(fieldsOf(parse({ firstDueMonth: "" }))).toContain("firstDueMonth");
    expect(fieldsOf(parse({ firstDueMonth: "2026-13" }))).toContain("firstDueMonth");
    expect(fieldsOf(parse({ firstDueMonth: "février" }))).toContain("firstDueMonth");
    expect(fieldsOf(parse({ firstDueMonth: "1969-12" }))).toContain("firstDueMonth");
    expect(fieldsOf(parse({ paymentDay: "0" }))).toContain("paymentDay");
    expect(fieldsOf(parse({ paymentDay: "32" }))).toContain("paymentDay");
  });

  it("rejects a deferral that leaves no amortising period", () => {
    expect(
      fieldsOf(parse({ termValue: "12", interestOnlyMonths: "12" })),
    ).toContain("interestOnlyMonths");
    expect(
      fieldsOf(parse({ termValue: "12", interestOnlyMonths: "13" })),
    ).toContain("interestOnlyMonths");
    expect(
      fieldsOf(parse({ termValue: "12", interestOnlyMonths: "-1" })),
    ).toContain("interestOnlyMonths");
  });

  it("requires the parameter of the chosen insurance mode", () => {
    expect(
      fieldsOf(parse({ insuranceMode: "FIXED_MONTHLY", insuranceMonthlyAmount: "" })),
    ).toContain("insuranceMonthlyAmount");
    expect(
      fieldsOf(parse({ insuranceMode: "FIXED_MONTHLY", insuranceMonthlyAmount: "0" })),
    ).toContain("insuranceMonthlyAmount");
    expect(
      fieldsOf(parse({ insuranceMode: "RATE_OF_PRINCIPAL", insuranceRate: "" })),
    ).toContain("insuranceRate");
    expect(
      fieldsOf(parse({ insuranceMode: "RATE_OF_BALANCE", insuranceRate: "" })),
    ).toContain("insuranceRate");
    expect(
      fieldsOf(parse({ insuranceMode: "RATE_OF_BALANCE", insuranceRate: "101" })),
    ).toContain("insuranceRate");
  });

  it("rejects missing or negative fees and an oversized lender", () => {
    const missing = parse({ fees: "" });
    expect(fieldsOf(missing)).toContain("fees");
    expect(!missing.success && missing.error.issues[0].message).toMatch(/frais de dossier/i);

    const negative = parse({ fees: "-1" });
    expect(fieldsOf(negative)).toContain("fees");
    expect(!negative.success && negative.error.issues[0].message).toMatch(/négatifs/i);

    expect(fieldsOf(parse({ lender: "x".repeat(161) }))).toContain("lender");
  });

  it("states missing rate and term in their own words, never as zero", () => {
    const rate = parse({ annualRate: "" });
    expect(!rate.success && rate.error.issues[0].message).toMatch(/Renseignez le taux annuel/);

    const term = parse({ termValue: "" });
    expect(!term.success && term.error.issues[0].message).toMatch(/Renseignez la durée/);
  });

  it("drops the insurance parameter the chosen mode does not use", () => {
    const fixed = termsOf({
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: "25,00",
      insuranceRate: "0,36 %",
    });
    expect(fixed.insuranceMonthlyAmount?.toFixed(2)).toBe("25.00");
    expect(fixed.insuranceRate).toBeNull();

    const rate = termsOf({
      insuranceMode: "RATE_OF_PRINCIPAL",
      insuranceMonthlyAmount: "25,00",
      insuranceRate: "0,36 %",
    });
    expect(rate.insuranceMonthlyAmount).toBeNull();
    expect(rate.insuranceRate?.toFixed(4)).toBe("0.3600");
  });
});

describe("date and prefill helpers", () => {
  it("anchors the first due date at the UTC first day of the month", () => {
    expect(firstDueDateOf("2026-02").toISOString()).toBe("2026-02-01T00:00:00.000Z");
  });

  it("builds plain values for the loan creation form", () => {
    const prefill = toLoanFormPrefill(
      termsOf({ lender: "Banque de test", propertyId: "property-1" }),
      { lender: "Banque de test", purpose: "MORTGAGE", propertyId: "property-1" },
    );

    expect(prefill).toEqual({
      id: "",
      label: "",
      lender: "Banque de test",
      notes: "",
      purpose: "MORTGAGE",
      currency: "EUR",
      initialPrincipal: "200000.00",
      annualRate: "3.45",
      termMonths: "240",
      startDate: "",
      firstDueDate: "2026-02-05",
      paymentDay: "5",
      interestOnlyMonths: "0",
      insuranceMode: "NONE",
      insuranceMonthlyAmount: "",
      insuranceRate: "",
      fees: "0.00",
      propertyId: "property-1",
      outstandingBalance: "",
      balanceAsOf: "",
    });
  });

  it("clamps the prefilled first due date to the month's last day", () => {
    const prefill = toLoanFormPrefill(
      termsOf({ firstDueMonth: "2026-02", paymentDay: "31" }),
      { lender: null, purpose: "OTHER", propertyId: null },
    );

    expect(prefill.firstDueDate).toBe("2026-02-28");
    expect(prefill.paymentDay).toBe("31");
  });

  it("keeps exact strings for the other insurance modes", () => {
    const prefill = toLoanFormPrefill(
      termsOf({
        insuranceMode: "RATE_OF_BALANCE",
        insuranceRate: "0,3600 %",
        fees: "250,50",
      }),
      { lender: null, purpose: "CONSUMER", propertyId: null },
    );

    expect(prefill.insuranceMode).toBe("RATE_OF_BALANCE");
    expect(prefill.insuranceRate).toBe("0.36");
    expect(prefill.insuranceMonthlyAmount).toBe("");
    expect(prefill.fees).toBe("250.50");
    expect(new Decimal(prefill.initialPrincipal).toFixed(2)).toBe("200000.00");
  });
});
