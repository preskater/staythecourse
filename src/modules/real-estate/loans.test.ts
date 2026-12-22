import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { LoanSummary as RegistryLoanSummary } from "@/modules/loans/domain";
import {
  toPropertyLoanView,
  toRegistryLoanUpdate,
  toRegistryLoanWrite,
} from "./loan-adapter";
import {
  computeLoanTotals,
  computeMonthlyPayment,
  loanInputSchema,
  loanUpdateSchema,
  type LoanSummary,
} from "./loans";
import { computePropertyKpis, trailingTwelveMonthsPeriod } from "./kpis";

/** Fictitious amounts only. */
function loan(overrides: Partial<LoanSummary> = {}): LoanSummary {
  return {
    id: overrides.id ?? "loan-1",
    propertyId: overrides.propertyId ?? "property-1",
    label: overrides.label ?? "Crédit de test",
    currency: overrides.currency ?? "EUR",
    initialPrincipal: overrides.initialPrincipal ?? new Decimal("250000.00"),
    outstandingBalance:
      overrides.outstandingBalance === undefined
        ? new Decimal("198500.00")
        : overrides.outstandingBalance,
    balanceAsOf: overrides.balanceAsOf ?? null,
    interestRate:
      overrides.interestRate === undefined ? new Decimal("3.45") : overrides.interestRate,
    termMonths: overrides.termMonths === undefined ? 240 : overrides.termMonths,
    paymentAmount:
      overrides.paymentAmount === undefined ? new Decimal("1250.00") : overrides.paymentAmount,
    insuranceAmount:
      overrides.insuranceAmount === undefined ? new Decimal("45.00") : overrides.insuranceAmount,
    startDate: overrides.startDate ?? null,
    endDate: overrides.endDate ?? null,
    notes: overrides.notes ?? null,
  };
}

describe("computeLoanTotals", () => {
  it("sums the monthly cost (payment + insurance) and the outstanding debt", () => {
    const totals = computeLoanTotals([loan()], { currency: "EUR" });

    expect(totals.monthlyCost?.toFixed(2)).toBe("1295.00");
    expect(totals.outstandingDebt?.toFixed(2)).toBe("198500.00");
    expect(totals.unknownBalances).toBe(0);
  });

  it("reads a missing balance as unknown, never as zero", () => {
    const totals = computeLoanTotals([loan({ outstandingBalance: null })], { currency: "EUR" });

    expect(totals.outstandingDebt).toBeNull();
    expect(totals.unknownBalances).toBe(1);
  });

  it("leaves the monthly cost unknown when nothing is recorded", () => {
    const totals = computeLoanTotals(
      [loan({ paymentAmount: null, insuranceAmount: null })],
      { currency: "EUR" },
    );

    expect(totals.monthlyCost).toBeNull();
  });

  it("adds up two loans on the same property", () => {
    const totals = computeLoanTotals(
      [
        loan({ id: "loan-1" }),
        loan({
          id: "loan-2",
          outstandingBalance: new Decimal("50000.00"),
          paymentAmount: new Decimal("300.00"),
          insuranceAmount: new Decimal("10.00"),
        }),
      ],
      { currency: "EUR" },
    );

    expect(totals.monthlyCost?.toFixed(2)).toBe("1605.00");
    expect(totals.outstandingDebt?.toFixed(2)).toBe("248500.00");
    expect(totals.unknownBalances).toBe(0);
  });

  it("counts a loan with a payment but no balance without inventing a debt", () => {
    const totals = computeLoanTotals(
      [loan({ outstandingBalance: null }), loan({ id: "loan-2" })],
      { currency: "EUR" },
    );

    expect(totals.outstandingDebt?.toFixed(2)).toBe("198500.00");
    expect(totals.unknownBalances).toBe(1);
  });

  it("refuses to mix currencies in one total", () => {
    expect(() =>
      computeLoanTotals([loan(), loan({ id: "loan-2", currency: "USD" })], { currency: "EUR" }),
    ).toThrow(/currency/);
  });

  it("keeps one total per currency when grouped", () => {
    const euros = computeLoanTotals([loan()], { currency: "EUR" });
    const dollars = computeLoanTotals(
      [loan({ id: "usd", currency: "USD", outstandingBalance: new Decimal("1000.00") })],
      { currency: "USD" },
    );

    expect(euros.currency).toBe("EUR");
    expect(dollars.currency).toBe("USD");
    expect(dollars.outstandingDebt?.toFixed(2)).toBe("1000.00");
  });
});

describe("loanInputSchema", () => {
  const valid = {
    propertyId: "property-1",
    label: "Crédit immobilier",
    currency: "EUR",
    initialPrincipal: "250 000,00",
    outstandingBalance: "198 500,00",
    balanceAsOf: "2026-01-01",
    interestRate: "3,45",
    termMonths: "240",
    paymentAmount: "1 250,00",
    insuranceAmount: "45,00",
    startDate: "2021-06-01",
    endDate: "2041-06-01",
    notes: "",
  };

  it("parses a full loan into exact decimals and calendar days", () => {
    const parsed = loanInputSchema.safeParse(valid);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    expect(parsed.data.initialPrincipal.toFixed(2)).toBe("250000.00");
    expect(parsed.data.interestRate?.toFixed(2)).toBe("3.45");
    expect(parsed.data.termMonths).toBe(240);
    expect(parsed.data.balanceAsOf?.toISOString().slice(0, 10)).toBe("2026-01-01");
    expect(parsed.data.notes).toBeNull();
  });

  it("refuses a non-positive principal", () => {
    expect(loanInputSchema.safeParse({ ...valid, initialPrincipal: "0" }).success).toBe(false);
    expect(loanInputSchema.safeParse({ ...valid, initialPrincipal: "-10" }).success).toBe(false);
  });

  it("refuses a balance without its observation date", () => {
    const parsed = loanInputSchema.safeParse({ ...valid, balanceAsOf: "" });
    expect(parsed.success).toBe(false);
  });

  it("refuses a balance date without a balance", () => {
    const parsed = loanInputSchema.safeParse({ ...valid, outstandingBalance: "" });
    expect(parsed.success).toBe(false);
  });

  it("refuses an end date before the start date", () => {
    const parsed = loanInputSchema.safeParse({ ...valid, endDate: "2020-01-01" });
    expect(parsed.success).toBe(false);
  });

  it("treats empty optional fields as unknown", () => {
    const parsed = loanInputSchema.safeParse({
      ...valid,
      outstandingBalance: "",
      balanceAsOf: "",
      interestRate: "",
      termMonths: "",
      paymentAmount: "",
      insuranceAmount: "",
      startDate: "",
      endDate: "",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    expect(parsed.data.outstandingBalance).toBeNull();
    expect(parsed.data.interestRate).toBeNull();
    expect(parsed.data.termMonths).toBeNull();
    expect(parsed.data.paymentAmount).toBeNull();
  });

  it("requires an identifier when updating", () => {
    expect(loanUpdateSchema.safeParse(valid).success).toBe(false);
    expect(loanUpdateSchema.safeParse({ ...valid, id: "loan-1" }).success).toBe(true);
  });
});

describe("computeMonthlyPayment", () => {
  it("computes the annuity payment for a full loan", () => {
    const payment = computeMonthlyPayment({
      principal: new Decimal("250000.00"),
      termMonths: 240,
      annualRatePercent: new Decimal("3.45"),
    });

    expect(payment?.toFixed(2)).toBe("1443.48");
  });

  it("scales with the amount, term and rate", () => {
    const short = computeMonthlyPayment({
      principal: new Decimal("12000.00"),
      termMonths: 36,
      annualRatePercent: new Decimal("5.25"),
    });

    expect(short?.toFixed(2)).toBe("361.00");
  });

  it("treats a zero rate as an interest-free loan", () => {
    const payment = computeMonthlyPayment({
      principal: new Decimal("250000.00"),
      termMonths: 240,
      annualRatePercent: new Decimal("0"),
    });

    expect(payment?.toFixed(2)).toBe("1041.67");
  });

  it("returns nothing when the rate is missing, never a zero", () => {
    expect(
      computeMonthlyPayment({
        principal: new Decimal("250000.00"),
        termMonths: 240,
        annualRatePercent: null,
      }),
    ).toBeNull();
  });

  it("returns nothing without a usable term", () => {
    const base = {
      principal: new Decimal("250000.00"),
      annualRatePercent: new Decimal("3.45"),
    };

    expect(computeMonthlyPayment({ ...base, termMonths: null })).toBeNull();
    expect(computeMonthlyPayment({ ...base, termMonths: 0 })).toBeNull();
    expect(computeMonthlyPayment({ ...base, termMonths: -12 })).toBeNull();
  });

  it("returns nothing for a non-positive principal", () => {
    expect(
      computeMonthlyPayment({
        principal: new Decimal("0"),
        termMonths: 240,
        annualRatePercent: new Decimal("3.45"),
      }),
    ).toBeNull();
  });
});


/** A registry Loan as the adapter receives it (M21-06). */
function registryLoan(
  overrides: Partial<RegistryLoanSummary> = {},
): RegistryLoanSummary {
  return {
    id: "reg-loan-1",
    label: "Crédit registre",
    lender: null,
    notes: null,
    purpose: "REAL_ESTATE_INVESTMENT",
    currency: "EUR",
    initialPrincipal: new Decimal("250000.00"),
    annualRate: new Decimal("3.45"),
    termMonths: 240,
    startDate: new Date(Date.UTC(2021, 5, 1)),
    firstDueDate: null,
    paymentDay: null,
    interestOnlyMonths: 0,
    insuranceMode: "FIXED_MONTHLY",
    insuranceMonthlyAmount: new Decimal("45.00"),
    insuranceRate: null,
    fees: null,
    propertyId: "property-1",
    propertyName: null,
    endDate: new Date(Date.UTC(2041, 5, 1)),
    legacyPropertyLoanId: "legacy-loan-1",
    recordedPaymentAmount: new Decimal("1250.00"),
    recordedInsuranceAmount: new Decimal("45.00"),
    outstandingBalance: new Decimal("198500.00"),
    balanceAsOf: new Date(Date.UTC(2026, 0, 1)),
    archived: false,
    archivedAt: null,
    createdAt: new Date(Date.UTC(2021, 5, 2)),
    updatedAt: new Date(Date.UTC(2026, 0, 2)),
    ...overrides,
  };
}

const FORM_VALUES = {
  propertyId: "property-1",
  label: "Crédit immobilier de test",
  currency: "EUR",
  initialPrincipal: "250 000,00",
  outstandingBalance: "198 500,00",
  balanceAsOf: "2026-01-01",
  interestRate: "3,45",
  termMonths: "240",
  paymentAmount: "1 250,00",
  insuranceAmount: "45,00",
  startDate: "2021-06-01",
  endDate: "2041-06-01",
  notes: "",
};

function validatedForm(overrides: Record<string, unknown> = {}) {
  const parsed = loanInputSchema.safeParse({ ...FORM_VALUES, ...overrides });
  if (!parsed.success) {
    throw new Error(`fixture invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}

describe("toPropertyLoanView", () => {
  it("keeps a migrated legacy loan identical: recorded payment and insurance, same dates", () => {
    const view = toPropertyLoanView(registryLoan());

    expect(view).toMatchObject({
      id: "reg-loan-1",
      propertyId: "property-1",
      label: "Crédit registre",
      currency: "EUR",
      interestRate: new Decimal("3.45"),
      termMonths: 240,
      outstandingBalance: new Decimal("198500.00"),
      startDate: new Date(Date.UTC(2021, 5, 1)),
      endDate: new Date(Date.UTC(2041, 5, 1)),
    });
    // No first due date: no schedule is invented, the bank-stated payment stays.
    expect(view?.paymentAmount?.toFixed(2)).toBe("1250.00");
    expect(view?.insuranceAmount?.toFixed(2)).toBe("45.00");
  });

  it("derives the monthly cost from the engine when the loan has a usable schedule", () => {
    const view = toPropertyLoanView(
      registryLoan({
        initialPrincipal: new Decimal("200000.00"),
        annualRate: new Decimal("3.45"),
        termMonths: 240,
        firstDueDate: new Date(Date.UTC(2026, 1, 5)),
        paymentDay: 5,
        insuranceMode: "NONE",
        insuranceMonthlyAmount: null,
        recordedPaymentAmount: null,
        recordedInsuranceAmount: null,
        fees: new Decimal("0.00"),
      }),
    );

    expect(view?.paymentAmount?.toFixed(2)).toBe("1154.79");
    expect(view?.insuranceAmount?.toFixed(2)).toBe("0.00");
  });

  it("keeps a partial legacy loan unknown, never zero, and invents no schedule", () => {
    const view = toPropertyLoanView(
      registryLoan({
        annualRate: null,
        termMonths: null,
        insuranceMode: null,
        insuranceMonthlyAmount: null,
        recordedPaymentAmount: null,
        recordedInsuranceAmount: null,
        outstandingBalance: null,
        balanceAsOf: null,
      }),
    );

    expect(view).not.toBeNull();
    expect(view?.interestRate).toBeNull();
    expect(view?.termMonths).toBeNull();
    expect(view?.paymentAmount).toBeNull();
    expect(view?.insuranceAmount).toBeNull();
    expect(view?.outstandingBalance).toBeNull();

    const totals = computeLoanTotals([view!], { currency: "EUR" });
    expect(totals.monthlyCost).toBeNull();
    expect(totals.outstandingDebt).toBeNull();
    expect(totals.unknownBalances).toBe(1);
  });

  it("computes a rate-of-principal insurance even when the schedule is not usable", () => {
    const view = toPropertyLoanView(
      registryLoan({
        insuranceMode: "RATE_OF_PRINCIPAL",
        insuranceRate: new Decimal("0.36"),
        insuranceMonthlyAmount: null,
        recordedInsuranceAmount: null,
        recordedPaymentAmount: new Decimal("1250.00"),
      }),
    );

    expect(view?.paymentAmount?.toFixed(2)).toBe("1250.00");
    expect(view?.insuranceAmount?.toFixed(2)).toBe("75.00");
  });

  it("returns null for a loan without a property", () => {
    expect(toPropertyLoanView(registryLoan({ propertyId: null }))).toBeNull();
  });
});

describe("property financing totals identical before and after the switch", () => {
  const legacyLoans: LoanSummary[] = [
    loan({ id: "legacy-1", propertyId: "property-1" }),
    loan({
      id: "legacy-2",
      propertyId: "property-1",
      initialPrincipal: new Decimal("50000.00"),
      outstandingBalance: new Decimal("50000.00"),
      paymentAmount: new Decimal("300.00"),
      insuranceAmount: new Decimal("10.00"),
    }),
    loan({
      id: "legacy-3",
      propertyId: "property-1",
      label: "Crédit sans taux",
      initialPrincipal: new Decimal("20000.00"),
      outstandingBalance: null,
      interestRate: null,
      termMonths: null,
      paymentAmount: new Decimal("200.00"),
      insuranceAmount: null,
    }),
  ];

  const migratedLoans = legacyLoans.map((legacy, index) =>
    registryLoan({
      id: `migrated-${index}`,
      label: legacy.label,
      currency: legacy.currency,
      initialPrincipal: legacy.initialPrincipal,
      annualRate: legacy.interestRate,
      termMonths: legacy.termMonths,
      startDate: legacy.startDate,
      endDate: legacy.endDate,
      propertyId: legacy.propertyId,
      outstandingBalance: legacy.outstandingBalance,
      balanceAsOf: legacy.balanceAsOf,
      notes: legacy.notes,
      insuranceMode:
        legacy.insuranceAmount === null
          ? null
          : legacy.insuranceAmount.isZero()
            ? "NONE"
            : "FIXED_MONTHLY",
      insuranceMonthlyAmount:
        legacy.insuranceAmount !== null && legacy.insuranceAmount.greaterThan(0)
          ? legacy.insuranceAmount
          : null,
      recordedPaymentAmount: legacy.paymentAmount,
      recordedInsuranceAmount: legacy.insuranceAmount,
    }),
  );

  it("produces identical monthly cost, outstanding debt and unknown balances", () => {
    const before = computeLoanTotals(legacyLoans, { currency: "EUR" });
    const after = computeLoanTotals(
      migratedLoans
        .map(toPropertyLoanView)
        .filter((entry): entry is LoanSummary => entry !== null),
      { currency: "EUR" },
    );

    expect(after.monthlyCost?.toFixed(2)).toBe(before.monthlyCost?.toFixed(2));
    expect(before.monthlyCost?.toFixed(2)).toBe("1805.00");
    expect(after.outstandingDebt?.toFixed(2)).toBe(before.outstandingDebt?.toFixed(2));
    expect(before.outstandingDebt?.toFixed(2)).toBe("248500.00");
    expect(after.unknownBalances).toBe(before.unknownBalances);
    expect(before.unknownBalances).toBe(1);
  });

  it("produces the same financing KPI over the trailing window", () => {
    const period = trailingTwelveMonthsPeriod(new Date("2026-12-15T00:00:00.000Z"));
    const input = {
      currency: "EUR" as const,
      occupancy: "RENTED" as const,
      purchasePrice: null,
      cashflows: [],
      period,
    };

    const before = computePropertyKpis({ ...input, loans: legacyLoans });
    const after = computePropertyKpis({
      ...input,
      loans: migratedLoans
        .map(toPropertyLoanView)
        .filter((entry): entry is LoanSummary => entry !== null),
    });

    expect(after.financingCost.value?.toFixed(2)).toBe(
      before.financingCost.value?.toFixed(2),
    );
    expect(after.loansWithoutStartDate).toBe(before.loansWithoutStartDate);
  });
});

describe("registry write mapping", () => {
  it("creates a registry loan from the legacy property form", () => {
    const write = toRegistryLoanWrite(validatedForm());

    expect(write).toMatchObject({
      purpose: "REAL_ESTATE_INVESTMENT",
      propertyId: "property-1",
      firstDueDate: null,
      paymentDay: null,
      interestOnlyMonths: 0,
      insuranceMode: "FIXED_MONTHLY",
      insuranceRate: null,
      fees: null,
      lender: null,
      endDate: new Date(Date.UTC(2041, 5, 1)),
    });
    expect(write.annualRate?.toFixed(4)).toBe("3.4500");
    expect(write.insuranceMonthlyAmount?.toFixed(2)).toBe("45.00");
    expect(write.recordedPaymentAmount?.toFixed(2)).toBe("1250.00");
    expect(write.recordedInsuranceAmount?.toFixed(2)).toBe("45.00");
  });

  it("keeps an absent legacy insurance unknown and a zero insurance as NONE", () => {
    const unknown = toRegistryLoanWrite(validatedForm({ insuranceAmount: "" }));
    expect(unknown.insuranceMode).toBeNull();
    expect(unknown.insuranceMonthlyAmount).toBeNull();
    expect(unknown.recordedInsuranceAmount).toBeNull();

    const none = toRegistryLoanWrite(validatedForm({ insuranceAmount: "0" }));
    expect(none.insuranceMode).toBe("NONE");
    expect(none.insuranceMonthlyAmount).toBeNull();
    expect(none.recordedInsuranceAmount?.toFixed(2)).toBe("0.00");
  });

  it("accepts a zero insurance amount in the form and refuses a negative one", () => {
    expect(loanInputSchema.safeParse({ ...FORM_VALUES, insuranceAmount: "0" }).success).toBe(
      true,
    );
    expect(
      loanInputSchema.safeParse({ ...FORM_VALUES, insuranceAmount: "-1" }).success,
    ).toBe(false);
  });

  it("preserves registry-only fields on update, including a rate-based insurance", () => {
    const existing = registryLoan({
      firstDueDate: new Date(Date.UTC(2026, 1, 5)),
      paymentDay: 5,
      interestOnlyMonths: 2,
      fees: new Decimal("250.00"),
      lender: "Banque de test",
      purpose: "MORTGAGE",
      insuranceMode: "RATE_OF_BALANCE",
      insuranceMonthlyAmount: null,
      insuranceRate: new Decimal("0.36"),
      recordedInsuranceAmount: new Decimal("7.50"),
      recordedPaymentAmount: null,
    });

    const write = toRegistryLoanUpdate(
      existing,
      validatedForm({ label: "Libellé modifié", insuranceAmount: "9,99" }),
    );

    expect(write.label).toBe("Libellé modifié");
    expect(write.firstDueDate).toEqual(existing.firstDueDate);
    expect(write.paymentDay).toBe(5);
    expect(write.interestOnlyMonths).toBe(2);
    expect(write.fees?.toFixed(2)).toBe("250.00");
    expect(write.lender).toBe("Banque de test");
    expect(write.purpose).toBe("MORTGAGE");
    expect(write.insuranceMode).toBe("RATE_OF_BALANCE");
    expect(write.insuranceRate?.toFixed(4)).toBe("0.3600");
    expect(write.insuranceMonthlyAmount).toBeNull();
    expect(write.recordedInsuranceAmount?.toFixed(2)).toBe("9.99");
    expect(write.recordedPaymentAmount?.toFixed(2)).toBe("1250.00");
  });

  it("replaces a fixed insurance from the form on update", () => {
    const existing = registryLoan({ insuranceMode: "FIXED_MONTHLY" });

    const changed = toRegistryLoanUpdate(existing, validatedForm({ insuranceAmount: "60" }));
    expect(changed.insuranceMode).toBe("FIXED_MONTHLY");
    expect(changed.insuranceMonthlyAmount?.toFixed(2)).toBe("60.00");
    expect(changed.insuranceRate).toBeNull();

    const cleared = toRegistryLoanUpdate(existing, validatedForm({ insuranceAmount: "" }));
    expect(cleared.insuranceMode).toBeNull();
    expect(cleared.insuranceMonthlyAmount).toBeNull();
    expect(cleared.recordedInsuranceAmount).toBeNull();

    const zero = toRegistryLoanUpdate(existing, validatedForm({ insuranceAmount: "0" }));
    expect(zero.insuranceMode).toBe("NONE");
    expect(zero.insuranceMonthlyAmount).toBeNull();
  });
});
