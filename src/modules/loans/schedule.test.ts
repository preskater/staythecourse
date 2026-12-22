import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { LoanSummary } from "./domain";
import { loanPaymentForMonth, loanPaymentsInRange, loansWithoutSchedule } from "./schedule";

/** Fictitious values only: no real loan or lender ever reaches a fixture. */
function loan(overrides: Partial<LoanSummary> = {}): LoanSummary {
  return {
    id: "loan-1",
    label: "Prêt de test",
    lender: null,
    notes: null,
    purpose: "CONSUMER",
    currency: "EUR",
    initialPrincipal: new Decimal("250000.00"),
    annualRate: new Decimal("3.45"),
    termMonths: 240,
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

describe("loanPaymentForMonth", () => {
  it("places the annuity on the first due date's day, insurance included", () => {
    const payment = loanPaymentForMonth(
      loan({
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: new Decimal("25.00"),
      }),
      2026,
      2,
    );

    expect(payment).not.toBeNull();
    expect(payment?.date.toISOString()).toBe("2026-02-05T00:00:00.000Z");
    expect(payment?.instalment?.toFixed(2)).toBe("1443.48");
    expect(payment?.insurance?.toFixed(2)).toBe("25.00");
    expect(payment?.amount?.toFixed(2)).toBe("1468.48");
    expect(payment?.complete).toBe(true);
  });

  it("clamps a payment day to the last day of a short month", () => {
    const payment = loanPaymentForMonth(
      loan({ firstDueDate: new Date(Date.UTC(2026, 0, 31)), paymentDay: 31 }),
      2026,
      2,
    );

    expect(payment?.date.toISOString()).toBe("2026-02-28T00:00:00.000Z");
  });

  it("pays interest only during a deferral, then the annuity", () => {
    const deferred = loan({ interestOnlyMonths: 12 });

    const firstMonth = loanPaymentForMonth(deferred, 2026, 1);
    const afterDeferral = loanPaymentForMonth(deferred, 2027, 1);

    expect(firstMonth?.interestOnly).toBe(true);
    // 250 000 € at 3,45 % a year: one month of interest.
    expect(firstMonth?.instalment?.toFixed(2)).toBe("718.75");
    expect(afterDeferral?.interestOnly).toBe(false);
    // 228 amortising months left, on the full principal: the deferral paid interest only.
    expect(afterDeferral?.instalment?.toFixed(2)).toBe("1496.37");
  });

  it("stops at the recorded term, deferral included", () => {
    const short = loan({ termMonths: 12 });

    // First due January 2026, so the twelfth and last payment falls in December.
    expect(loanPaymentForMonth(short, 2026, 12)).not.toBeNull();
    expect(loanPaymentForMonth(short, 2027, 1)).toBeNull();
  });

  it("has no payment before the first due date", () => {
    expect(loanPaymentForMonth(loan(), 2025, 11)).toBeNull();
  });

  it("has no schedule without a first due date, never a guessed one", () => {
    expect(loanPaymentForMonth(loan({ firstDueDate: null }), 2026, 1)).toBeNull();
  });

  it("keeps the date but leaves an unknown rate unvalued, never at zero", () => {
    const payment = loanPaymentForMonth(loan({ annualRate: null }), 2026, 1);

    expect(payment?.date.toISOString()).toBe("2026-01-05T00:00:00.000Z");
    expect(payment?.instalment).toBeNull();
    // An insurance premium alone is not a payment: the outflow stays unvalued.
    expect(payment?.amount).toBeNull();
    expect(payment?.complete).toBe(false);
  });

  it("marks a payment partial when the insurance is not recorded", () => {
    const payment = loanPaymentForMonth(loan({ insuranceMode: null }), 2026, 1);

    expect(payment?.instalment?.toFixed(2)).toBe("1443.48");
    expect(payment?.insurance).toBeNull();
    expect(payment?.amount?.toFixed(2)).toBe("1443.48");
    expect(payment?.complete).toBe(false);
  });

  it("stops a loan whose recorded balance is zero, never inventing instalments", () => {
    const settled = loan({
      balanceAsOf: new Date(Date.UTC(2026, 1, 1)),
      outstandingBalance: new Decimal("0.00"),
    });

    expect(loanPaymentForMonth(settled, 2026, 3)).toBeNull();
  });

  it("carries the archived flag instead of hiding the loan", () => {
    expect(loanPaymentForMonth(loan({ archived: true }), 2026, 1)?.archived).toBe(true);
  });
});

describe("loanPaymentsInRange", () => {
  it("returns the payments dated inside the window, sorted, across loans", () => {
    const late = loan({ id: "late", label: "Z prêt", firstDueDate: new Date(Date.UTC(2026, 0, 20)) });
    const early = loan({ id: "early", label: "A prêt", firstDueDate: new Date(Date.UTC(2026, 0, 3)) });

    const payments = loanPaymentsInRange(
      [late, early],
      new Date(Date.UTC(2026, 0, 1)),
      new Date(Date.UTC(2026, 1, 1)),
    );

    expect(payments.map((payment) => payment.loanId)).toEqual(["early", "late"]);
  });

  it("excludes the exclusive end boundary", () => {
    const payments = loanPaymentsInRange(
      [loan({ firstDueDate: new Date(Date.UTC(2026, 1, 1)) })],
      new Date(Date.UTC(2026, 0, 1)),
      new Date(Date.UTC(2026, 1, 1)),
    );

    expect(payments).toHaveLength(0);
  });
});

describe("loansWithoutSchedule", () => {
  it("names the loans that cannot produce a payment", () => {
    const result = loansWithoutSchedule([
      loan({ id: "ok" }),
      loan({ id: "missing", label: "Sans date", firstDueDate: null }),
    ]);

    expect(result.map((entry) => entry.loan.id)).toEqual(["missing"]);
    expect(result[0].reason).toContain("première échéance");
  });
});
