import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { Currency } from "@/lib/money";
import type { TransactionType } from "@/modules/budget/domain";
import type { LoanSummary } from "./domain";
import {
  PAYMENT_CANDIDATE_LIMIT,
  PAYMENT_CANDIDATE_WINDOW_DAYS,
  computeLoanReimbursement,
  loanPaymentLinkInputSchema,
  loanPaymentUnlinkInputSchema,
  loanScheduleFor,
  paymentCandidateWindow,
  rankPaymentCandidates,
  type LoanPaymentLink,
  type PaymentCandidate,
} from "./reimbursement";

/** Fictitious values only: no real loan or lender ever reaches a fixture. */
function loanSummary(overrides: Partial<LoanSummary> = {}): LoanSummary {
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

function scheduleOf(loan: LoanSummary) {
  const result = loanScheduleFor(loan);
  if (!result.ok) {
    throw new Error("fixture schedule must be computable");
  }
  return result.schedule;
}

function link(input: {
  id?: string;
  periodIndex: number | null;
  amount: string;
  date?: Date;
  currency?: Currency;
  type?: TransactionType;
  label?: string;
}): LoanPaymentLink {
  const id = input.id ?? `payment-${input.periodIndex ?? "none"}-${input.amount}`;
  return {
    id,
    periodIndex: input.periodIndex,
    transaction: {
      id: `tx-${id}`,
      label: input.label ?? "Prélèvement de test",
      amount: new Decimal(input.amount),
      currency: input.currency ?? "EUR",
      operationDate: input.date ?? new Date(Date.UTC(2026, 0, 5)),
      accountId: "account-1",
      accountName: "Compte de test",
      type: input.type ?? "EXPENSE",
    },
  };
}

function candidate(
  id: string,
  overrides: Partial<PaymentCandidate> = {},
): PaymentCandidate {
  return {
    id,
    label: "Prélèvement de test",
    amount: new Decimal("-350.02"),
    currency: "EUR",
    operationDate: new Date(Date.UTC(2026, 0, 5)),
    accountId: "account-1",
    accountName: "Compte de test",
    type: "EXPENSE",
    ...overrides,
  };
}

const TODAY = new Date(Date.UTC(2026, 1, 10));

describe("loanScheduleFor", () => {
  it("builds the schedule from complete terms, resolving the payment day and tolerating unknown fees", () => {
    const loan = loanSummary({
      termMonths: 2,
      firstDueDate: new Date(Date.UTC(2026, 0, 31)),
      fees: null,
    });
    const result = loanScheduleFor(loan);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.schedule.periods.map((period) => period.dueDate.toISOString())).toEqual([
        "2026-01-31T00:00:00.000Z",
        "2026-02-28T00:00:00.000Z",
      ]);
    }
  });

  it("names every missing term instead of treating it as zero", () => {
    const result = loanScheduleFor(
      loanSummary({
        annualRate: null,
        termMonths: null,
        firstDueDate: null,
        insuranceMode: null,
      }),
    );

    expect(result).toEqual({
      ok: false,
      reason: "MISSING_TERMS",
      missing: ["taux annuel", "durée", "première échéance", "assurance"],
    });
  });

  it("requires the parameter of the chosen insurance mode", () => {
    const fixed = loanScheduleFor(
      loanSummary({ insuranceMode: "FIXED_MONTHLY", insuranceMonthlyAmount: null }),
    );
    const principal = loanScheduleFor(
      loanSummary({ insuranceMode: "RATE_OF_PRINCIPAL", insuranceRate: null }),
    );
    const balance = loanScheduleFor(
      loanSummary({ insuranceMode: "RATE_OF_BALANCE", insuranceRate: null }),
    );

    expect(fixed.ok).toBe(false);
    expect(!fixed.ok && fixed.reason === "MISSING_TERMS" && fixed.missing).toContain(
      "montant d'assurance",
    );
    expect(principal.ok).toBe(false);
    expect(!principal.ok && principal.reason === "MISSING_TERMS" && principal.missing).toContain(
      "taux d'assurance",
    );
    expect(balance.ok).toBe(false);
    expect(!balance.ok && balance.reason === "MISSING_TERMS" && balance.missing).toContain(
      "taux d'assurance",
    );
  });

  it("reports stored values the engine rejects as invalid, not as missing", () => {
    const result = loanScheduleFor(loanSummary({ termMonths: 0 }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("INVALID_TERMS");
      if (result.reason === "INVALID_TERMS") {
        expect(result.message.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("computeLoanReimbursement — status rules", () => {
  it("labels unlinked periods missing only once their due date has passed", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [],
      today: TODAY,
    });

    expect(result.periods).toHaveLength(4);
    expect(result.periods.map((period) => period.status)).toEqual([
      "MISSING",
      "MISSING",
      "UPCOMING",
      "UPCOMING",
    ]);
    expect(result.periods.every((period) => period.linkedTotal.isZero())).toBe(true);
    expect(result.periods.every((period) => period.expected.totalPayment.toFixed(2) === "300.00")).toBe(
      true,
    );
    expect(result.totals).toMatchObject({
      principalReimbursed: new Decimal(0),
      interestPaid: new Decimal(0),
      insurancePaid: new Decimal(0),
      remainingToPay: new Decimal("1200.00"),
    });
    expect(result.outstanding.discrepancy).toBeNull();
    expect(result.unassignedLinks).toEqual([]);
  });

  it("keeps a period due today upcoming", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [],
      today: new Date(Date.UTC(2026, 1, 5)),
    });

    expect(result.periods.map((period) => period.status)).toEqual([
      "MISSING",
      "UPCOMING",
      "UPCOMING",
      "UPCOMING",
    ]);
  });

  it("marks an exact payment PAID", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [link({ periodIndex: 0, amount: "-300.00" })],
      today: TODAY,
    });

    expect(result.periods[0].status).toBe("PAID");
    expect(result.periods[0].paid.principal.toFixed(2)).toBe("300.00");
    expect(result.periods[1].status).toBe("MISSING");
    expect(result.totals.principalReimbursed.toFixed(2)).toBe("300.00");
    expect(result.totals.remainingToPay.toFixed(2)).toBe("900.00");
  });

  it("treats one cent below as PARTIAL and one cent above as OVERPAID with an excess", () => {
    const loan = loanSummary();
    const schedule = scheduleOf(loan);

    const short = computeLoanReimbursement({
      loan,
      schedule,
      links: [link({ periodIndex: 0, amount: "-299.99" })],
      today: TODAY,
    });
    expect(short.periods[0].status).toBe("PARTIAL");
    expect(short.periods[0].paid.principal.toFixed(2)).toBe("299.99");
    expect(short.periods[0].excess.toFixed(2)).toBe("0.00");
    expect(short.totals.remainingToPay.toFixed(2)).toBe("900.01");

    const over = computeLoanReimbursement({
      loan,
      schedule,
      links: [link({ periodIndex: 0, amount: "-300.01" })],
      today: TODAY,
    });
    expect(over.periods[0].status).toBe("OVERPAID");
    expect(over.periods[0].paid.principal.toFixed(2)).toBe("300.00");
    expect(over.periods[0].excess.toFixed(2)).toBe("0.01");
    expect(over.totals.remainingToPay.toFixed(2)).toBe("900.00");
  });

  it("splits a partial payment over two transactions and marks PAID when they add up", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [
        link({
          id: "second",
          periodIndex: 0,
          amount: "-180.00",
          date: new Date(Date.UTC(2026, 0, 8)),
        }),
        link({
          id: "first",
          periodIndex: 0,
          amount: "-120.00",
          date: new Date(Date.UTC(2026, 0, 4)),
        }),
      ],
      today: TODAY,
    });

    expect(result.periods[0].status).toBe("PAID");
    expect(result.periods[0].linkedTotal.toFixed(2)).toBe("300.00");
    expect(result.periods[0].links.map((entry) => entry.id)).toEqual(["first", "second"]);
    expect(result.periods[0].paid.principal.toFixed(2)).toBe("300.00");
  });

  it("counts a partial split over two transactions as PARTIAL until the expected total is reached", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [
        link({ id: "a", periodIndex: 0, amount: "-100.00" }),
        link({ id: "b", periodIndex: 0, amount: "-150.00" }),
      ],
      today: TODAY,
    });

    expect(result.periods[0].status).toBe("PARTIAL");
    expect(result.periods[0].linkedTotal.toFixed(2)).toBe("250.00");
    expect(result.periods[0].paid.principal.toFixed(2)).toBe("250.00");
    expect(result.totals.remainingToPay.toFixed(2)).toBe("950.00");
  });

  it("marks a loan fully repaid once every period is paid", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [0, 1, 2, 3].map((periodIndex) =>
        link({ id: `p${periodIndex}`, periodIndex, amount: "-300.00" }),
      ),
      today: TODAY,
    });

    expect(result.periods.every((period) => period.status === "PAID")).toBe(true);
    expect(result.totals.principalReimbursed.toFixed(2)).toBe("1200.00");
    expect(result.totals.remainingToPay.toFixed(2)).toBe("0.00");
    expect(result.outstanding.computed.toFixed(2)).toBe("0.00");
  });

  it("marks a linked future period PAID: the link is the payment fact", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [link({ periodIndex: 3, amount: "-300.00" })],
      today: TODAY,
    });

    expect(result.periods[3].status).toBe("PAID");
  });
});

describe("computeLoanReimbursement — attribution and totals", () => {
  const loan = loanSummary({
    initialPrincipal: new Decimal("1000.00"),
    annualRate: new Decimal("12"),
    termMonths: 3,
    insuranceMode: "FIXED_MONTHLY",
    insuranceMonthlyAmount: new Decimal("10.00"),
  });
  const schedule = scheduleOf(loan);

  it("pins the fixture: interest 10.00, insurance 10.00, principal 330.02 on the first period", () => {
    const [first] = schedule.periods;
    expect(first.interest.toFixed(2)).toBe("10.00");
    expect(first.insurance.toFixed(2)).toBe("10.00");
    expect(first.principal.toFixed(2)).toBe("330.02");
    expect(first.totalPayment.toFixed(2)).toBe("350.02");
  });

  it("attributes the full scheduled components on PAID", () => {
    const result = computeLoanReimbursement({
      loan,
      schedule,
      links: [link({ periodIndex: 0, amount: "-350.02" })],
      today: TODAY,
    });

    expect(result.periods[0].status).toBe("PAID");
    expect(result.periods[0].paid.interest.toFixed(2)).toBe("10.00");
    expect(result.periods[0].paid.insurance.toFixed(2)).toBe("10.00");
    expect(result.periods[0].paid.principal.toFixed(2)).toBe("330.02");
    expect(result.totals.interestPaid.toFixed(2)).toBe("10.00");
    expect(result.totals.insurancePaid.toFixed(2)).toBe("10.00");
    expect(result.totals.principalReimbursed.toFixed(2)).toBe("330.02");
    expect(result.totals.remainingToPay.toFixed(2)).toBe("669.98");
  });

  it("caps OVERPAID at the scheduled components and never applies the excess forward", () => {
    const result = computeLoanReimbursement({
      loan,
      schedule,
      links: [link({ periodIndex: 0, amount: "-400.00" })],
      today: TODAY,
    });

    expect(result.periods[0].status).toBe("OVERPAID");
    expect(result.periods[0].excess.toFixed(2)).toBe("49.98");
    expect(result.periods[0].paid.principal.toFixed(2)).toBe("330.02");
    expect(result.periods[1].paid.principal.toFixed(2)).toBe("0.00");
    expect(result.totals.principalReimbursed.toFixed(2)).toBe("330.02");
  });

  it("imputes a PARTIAL amount to interest first, then insurance, then principal", () => {
    const interestOnly = computeLoanReimbursement({
      loan,
      schedule,
      links: [link({ periodIndex: 0, amount: "-4.00" })],
      today: TODAY,
    });
    expect(interestOnly.periods[0].paid.interest.toFixed(2)).toBe("4.00");
    expect(interestOnly.periods[0].paid.insurance.toFixed(2)).toBe("0.00");
    expect(interestOnly.periods[0].paid.principal.toFixed(2)).toBe("0.00");
    expect(interestOnly.totals.remainingToPay.toFixed(2)).toBe("1000.00");

    const intoInsurance = computeLoanReimbursement({
      loan,
      schedule,
      links: [link({ periodIndex: 0, amount: "-17.50" })],
      today: TODAY,
    });
    expect(intoInsurance.periods[0].paid.interest.toFixed(2)).toBe("10.00");
    expect(intoInsurance.periods[0].paid.insurance.toFixed(2)).toBe("7.50");
    expect(intoInsurance.periods[0].paid.principal.toFixed(2)).toBe("0.00");

    const intoPrincipal = computeLoanReimbursement({
      loan,
      schedule,
      links: [link({ periodIndex: 0, amount: "-25.00" })],
      today: TODAY,
    });
    expect(intoPrincipal.periods[0].paid.interest.toFixed(2)).toBe("10.00");
    expect(intoPrincipal.periods[0].paid.insurance.toFixed(2)).toBe("10.00");
    expect(intoPrincipal.periods[0].paid.principal.toFixed(2)).toBe("5.00");
    expect(intoPrincipal.totals.remainingToPay.toFixed(2)).toBe("995.00");
  });
  it("attributes no principal during an interest-only deferral and keeps the capital unchanged", () => {
    const deferred = loanSummary({
      initialPrincipal: new Decimal("12000.00"),
      annualRate: new Decimal("3"),
      termMonths: 12,
      interestOnlyMonths: 2,
    });
    const deferredSchedule = scheduleOf(deferred);

    const paid = computeLoanReimbursement({
      loan: deferred,
      schedule: deferredSchedule,
      links: [link({ periodIndex: 0, amount: "-30.00" })],
      today: TODAY,
    });
    expect(paid.periods[0].interestOnly).toBe(true);
    expect(paid.periods[0].expected.principal.toFixed(2)).toBe("0.00");
    expect(paid.periods[0].status).toBe("PAID");
    expect(paid.periods[0].paid.principal.toFixed(2)).toBe("0.00");
    expect(paid.totals.principalReimbursed.toFixed(2)).toBe("0.00");
    expect(paid.totals.interestPaid.toFixed(2)).toBe("30.00");
    expect(paid.totals.remainingToPay.toFixed(2)).toBe("12000.00");

    const over = computeLoanReimbursement({
      loan: deferred,
      schedule: deferredSchedule,
      links: [link({ periodIndex: 0, amount: "-40.00" })],
      today: TODAY,
    });
    expect(over.periods[0].status).toBe("OVERPAID");
    expect(over.periods[0].excess.toFixed(2)).toBe("10.00");
    expect(over.totals.principalReimbursed.toFixed(2)).toBe("0.00");
    expect(over.totals.remainingToPay.toFixed(2)).toBe("12000.00");
  });
});

describe("computeLoanReimbursement — outstanding comparison", () => {
  const loan = loanSummary({
    outstandingBalance: new Decimal("1000.00"),
    balanceAsOf: new Date(Date.UTC(2026, 0, 31)),
  });

  it("keeps the computed balance and the recorded snapshot apart and reports the discrepancy", () => {
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [link({ periodIndex: 0, amount: "-300.00" })],
      today: TODAY,
    });

    expect(result.outstanding.computed.toFixed(2)).toBe("900.00");
    expect(result.outstanding.recorded?.toFixed(2)).toBe("1000.00");
    expect(result.outstanding.balanceAsOf?.toISOString()).toBe("2026-01-31T00:00:00.000Z");
    expect(result.outstanding.discrepancy?.toFixed(2)).toBe("-100.00");
    expect(loan.outstandingBalance?.toFixed(2)).toBe("1000.00");
  });

  it("reports a zero discrepancy when both balances agree", () => {
    const result = computeLoanReimbursement({
      loan: loanSummary({
        outstandingBalance: new Decimal("900.00"),
        balanceAsOf: new Date(Date.UTC(2026, 0, 31)),
      }),
      schedule: scheduleOf(loan),
      links: [link({ periodIndex: 0, amount: "-300.00" })],
      today: TODAY,
    });

    expect(result.outstanding.discrepancy?.toFixed(2)).toBe("0.00");
  });

  it("reports the discrepancy as unavailable when no snapshot is recorded", () => {
    const result = computeLoanReimbursement({
      loan: loanSummary({ outstandingBalance: null, balanceAsOf: null }),
      schedule: scheduleOf(loan),
      links: [link({ periodIndex: 0, amount: "-300.00" })],
      today: TODAY,
    });

    expect(result.outstanding.recorded).toBeNull();
    expect(result.outstanding.balanceAsOf).toBeNull();
    expect(result.outstanding.discrepancy).toBeNull();
  });
});

describe("computeLoanReimbursement — unassigned links", () => {
  it("keeps null, out-of-range and cross-currency links out of statuses and totals", () => {
    const loan = loanSummary();
    const result = computeLoanReimbursement({
      loan,
      schedule: scheduleOf(loan),
      links: [
        link({ id: "null-period", periodIndex: null, amount: "-300.00" }),
        link({ id: "out-of-range", periodIndex: 99, amount: "-300.00" }),
        link({ id: "usd", periodIndex: 0, amount: "-300.00", currency: "USD" }),
      ],
      today: TODAY,
    });

    expect(result.unassignedLinks.map((entry) => entry.id)).toEqual([
      "null-period",
      "out-of-range",
      "usd",
    ]);
    expect(result.periods.every((period) => period.links.length === 0)).toBe(true);
    expect(result.periods[0].status).toBe("MISSING");
    expect(result.totals.principalReimbursed.toFixed(2)).toBe("0.00");
  });
});

describe("rankPaymentCandidates", () => {
  const dueDate = new Date(Date.UTC(2026, 0, 5));
  const expectedTotal = new Decimal("350.02");

  it("exposes the ±45-day window", () => {
    const window = paymentCandidateWindow(dueDate);
    expect(window.from.getTime()).toBe(dueDate.getTime() - PAYMENT_CANDIDATE_WINDOW_DAYS * 86_400_000);
    expect(window.to.getTime()).toBe(dueDate.getTime() + PAYMENT_CANDIDATE_WINDOW_DAYS * 86_400_000);
  });

  it("filters currency, sign, window, linked ids and transfers by default", () => {
    const transactions = [
      candidate("exact"),
      candidate("transfer", {
        amount: new Decimal("-350.02"),
        type: "TRANSFER",
        operationDate: new Date(Date.UTC(2026, 0, 4)),
      }),
      candidate("usd", { currency: "USD" }),
      candidate("inflow", { amount: new Decimal("350.02") }),
      candidate("linked"),
      candidate("too-early", { operationDate: new Date(Date.UTC(2025, 10, 20)) }),
      candidate("too-late", { operationDate: new Date(Date.UTC(2026, 1, 20)) }),
    ];

    const withoutTransfers = rankPaymentCandidates({
      transactions,
      currency: "EUR",
      expectedTotal,
      dueDate,
      includeTransfers: false,
      linkedTransactionIds: ["linked"],
    });
    expect(withoutTransfers.map((entry) => entry.id)).toEqual(["exact"]);

    const withTransfers = rankPaymentCandidates({
      transactions,
      currency: "EUR",
      expectedTotal,
      dueDate,
      includeTransfers: true,
      linkedTransactionIds: ["linked"],
    });
    expect(withTransfers.map((entry) => entry.id)).toEqual(["exact", "transfer"]);
  });

  it("ranks by amount difference, then date difference, deterministically", () => {
    const transactions = [
      candidate("off-by-one-cent", {
        amount: new Decimal("-350.03"),
        operationDate: dueDate,
      }),
      candidate("exact-three-days-earlier", {
        operationDate: new Date(Date.UTC(2026, 0, 2)),
      }),
      candidate("exact-on-due-date"),
      candidate("off-by-one-cent-same-day-later-id", {
        amount: new Decimal("-350.01"),
      }),
    ];

    const ranked = rankPaymentCandidates({
      transactions,
      currency: "EUR",
      expectedTotal,
      dueDate,
      includeTransfers: false,
      linkedTransactionIds: [],
    });

    expect(ranked.map((entry) => entry.id)).toEqual([
      "exact-on-due-date",
      "exact-three-days-earlier",
      "off-by-one-cent",
      "off-by-one-cent-same-day-later-id",
    ]);
  });

  it(`caps the list at ${PAYMENT_CANDIDATE_LIMIT} suggestions`, () => {
    const transactions = Array.from({ length: 12 }, (_, index) =>
      candidate(`tx-${String(index).padStart(2, "0")}`, {
        operationDate: new Date(Date.UTC(2026, 0, 1 + index)),
      }),
    );

    const ranked = rankPaymentCandidates({
      transactions,
      currency: "EUR",
      expectedTotal,
      dueDate,
      includeTransfers: false,
      linkedTransactionIds: [],
    });

    expect(ranked).toHaveLength(PAYMENT_CANDIDATE_LIMIT);
  });
});

describe("payment link input schemas", () => {
  it("accepts valid link and unlink payloads", () => {
    expect(
      loanPaymentLinkInputSchema.safeParse({
        loanId: "loan-1",
        transactionId: "tx-1",
        periodIndex: 0,
      }).success,
    ).toBe(true);
    expect(
      loanPaymentUnlinkInputSchema.safeParse({ loanId: "loan-1", paymentId: "payment-1" })
        .success,
    ).toBe(true);
  });

  it("rejects invalid identifiers and period indexes", () => {
    expect(
      loanPaymentLinkInputSchema.safeParse({
        loanId: "",
        transactionId: "tx-1",
        periodIndex: 0,
      }).success,
    ).toBe(false);
    expect(
      loanPaymentLinkInputSchema.safeParse({
        loanId: "loan-1",
        transactionId: "tx-1",
        periodIndex: -1,
      }).success,
    ).toBe(false);
    expect(
      loanPaymentLinkInputSchema.safeParse({
        loanId: "loan-1",
        transactionId: "tx-1",
        periodIndex: 1.5,
      }).success,
    ).toBe(false);
    expect(
      loanPaymentUnlinkInputSchema.safeParse({ loanId: "loan-1", paymentId: "" }).success,
    ).toBe(false);
  });
});
