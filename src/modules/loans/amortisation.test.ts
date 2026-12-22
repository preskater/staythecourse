import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { Currency } from "@/lib/money";
import {
  InvalidLoanTermsError,
  amortiseLoan,
  groupPeriodsByYear,
  loanTermsSchema,
  type AmortisationSchedule,
  type LoanTerms,
} from "./amortisation";
import { resolvePaymentDay, type LoanSummary } from "./domain";
import { loanPaymentForMonth } from "./schedule";

/** Fictitious values only: no real loan or lender ever reaches a fixture. */
function terms(overrides: Partial<LoanTerms> = {}): LoanTerms {
  return {
    initialPrincipal: new Decimal("200000.00"),
    annualRate: new Decimal("3.45"),
    termMonths: 240,
    firstDueDate: new Date(Date.UTC(2026, 0, 5)),
    paymentDay: 5,
    interestOnlyMonths: 0,
    insuranceMode: "NONE",
    insuranceMonthlyAmount: null,
    insuranceRate: null,
    fees: new Decimal("0.00"),
    currency: "EUR",
    ...overrides,
  };
}

function sum(values: readonly Decimal[]): Decimal {
  return values.reduce((total, value) => total.plus(value), new Decimal(0));
}

function expectScheduleInvariants(schedule: AmortisationSchedule, input: LoanTerms): void {
  expect(schedule.periods).toHaveLength(input.termMonths);
  expect(sum(schedule.periods.map((period) => period.principal)).toFixed(2)).toBe(
    input.initialPrincipal.toFixed(2),
  );
  expect(schedule.periods[schedule.periods.length - 1].closingBalance.toFixed(2)).toBe("0.00");
  expect(schedule.totals.numberOfPeriods).toBe(input.termMonths);

  let previousClosing = input.initialPrincipal;
  for (const period of schedule.periods) {
    expect(period.openingBalance.toFixed(2)).toBe(previousClosing.toFixed(2));
    expect(period.openingBalance.greaterThanOrEqualTo(0)).toBe(true);
    expect(period.closingBalance.greaterThanOrEqualTo(0)).toBe(true);
    expect(period.interest.greaterThanOrEqualTo(0)).toBe(true);
    expect(period.principal.greaterThanOrEqualTo(0)).toBe(true);
    expect(period.insurance.greaterThanOrEqualTo(0)).toBe(true);
    expect(period.closingBalance.toFixed(2)).toBe(
      period.openingBalance.minus(period.principal).toFixed(2),
    );
    expect(period.totalPayment.toFixed(2)).toBe(
      period.interest.plus(period.principal).plus(period.insurance).toFixed(2),
    );
    previousClosing = period.closingBalance;
  }

  expect(schedule.totals.totalInterest.toFixed(2)).toBe(
    sum(schedule.periods.map((period) => period.interest)).toFixed(2),
  );
  expect(schedule.totals.totalInsurance.toFixed(2)).toBe(
    sum(schedule.periods.map((period) => period.insurance)).toFixed(2),
  );
  expect(schedule.totals.totalFees.toFixed(2)).toBe(input.fees.toFixed(2));
  expect(schedule.totals.totalCost.toFixed(2)).toBe(
    schedule.totals.totalInterest
      .plus(schedule.totals.totalInsurance)
      .plus(schedule.totals.totalFees)
      .toFixed(2),
  );
  expect(schedule.totals.monthlyPayment.greaterThanOrEqualTo(0)).toBe(true);
}

describe("amortiseLoan — reference fixtures", () => {
  it("200 000 € at 3.45 % over 240 months", () => {
    const input = terms();
    const schedule = amortiseLoan(input);

    expect(schedule.totals.monthlyPayment.toFixed(2)).toBe("1154.79");
    expect(schedule.totals.totalInterest.toFixed(2)).toBe("77148.73");
    expect(schedule.periods[0].interest.toFixed(2)).toBe("575.00");
    expect(schedule.periods[0].principal.toFixed(2)).toBe("579.79");
    expect(schedule.periods[239].interest.toFixed(2)).toBe("3.31");
    expect(schedule.periods[239].principal.toFixed(2)).toBe("1150.61");
    expect(schedule.periods[239].totalPayment.toFixed(2)).toBe("1153.92");
    expectScheduleInvariants(schedule, input);
  });

  it("25 000 € at 6.9 % over 60 months", () => {
    const input = terms({
      initialPrincipal: new Decimal("25000.00"),
      annualRate: new Decimal("6.9"),
      termMonths: 60,
    });
    const schedule = amortiseLoan(input);

    expect(schedule.totals.monthlyPayment.toFixed(2)).toBe("493.85");
    expect(schedule.periods[0].interest.toFixed(2)).toBe("143.75");
    expect(schedule.periods[59].totalPayment.toFixed(2)).toBe("493.95");
    expect(schedule.totals.totalInterest.toFixed(2)).toBe("4631.10");
    expectScheduleInvariants(schedule, input);
  });

  it("120 000 € at 0 % over 120 months", () => {
    const input = terms({
      initialPrincipal: new Decimal("120000.00"),
      annualRate: new Decimal("0"),
      termMonths: 120,
    });
    const schedule = amortiseLoan(input);

    expect(schedule.totals.monthlyPayment.toFixed(2)).toBe("1000.00");
    expect(schedule.totals.totalInterest.toFixed(2)).toBe("0.00");
    expect(schedule.totals.totalCost.toFixed(2)).toBe("0.00");
    expect(schedule.totals.effectiveAnnualRate?.toFixed(4)).toBe("0.0000");
    expect(schedule.periods.every((period) => period.interest.isZero())).toBe(true);
    expect(schedule.periods.every((period) => period.totalPayment.toFixed(2) === "1000.00")).toBe(
      true,
    );
    expect(schedule.periods[119].principal.toFixed(2)).toBe("1000.00");
    expectScheduleInvariants(schedule, input);
  });
});

describe("amortiseLoan — rate and term edges", () => {
  it("pushes the zero-rate division residue onto the last instalment", () => {
    const input = terms({
      initialPrincipal: new Decimal("1000.00"),
      annualRate: new Decimal("0"),
      termMonths: 3,
    });
    const schedule = amortiseLoan(input);

    expect(schedule.periods.map((period) => period.totalPayment.toFixed(2))).toEqual([
      "333.33",
      "333.33",
      "333.34",
    ]);
    expect(schedule.periods.every((period) => !period.interest.isNegative())).toBe(true);
    expect(schedule.totals.totalInterest.toFixed(2)).toBe("0.00");
    expectScheduleInvariants(schedule, input);
  });

  it("handles a one-month term", () => {
    const input = terms({
      initialPrincipal: new Decimal("1000.00"),
      annualRate: new Decimal("12"),
      termMonths: 1,
    });
    const schedule = amortiseLoan(input);

    expect(schedule.periods).toHaveLength(1);
    expect(schedule.periods[0].interest.toFixed(2)).toBe("10.00");
    expect(schedule.periods[0].principal.toFixed(2)).toBe("1000.00");
    expect(schedule.periods[0].totalPayment.toFixed(2)).toBe("1010.00");
    expect(schedule.totals.effectiveAnnualRate?.toFixed(4)).toBe("12.6825");
    expectScheduleInvariants(schedule, input);
  });

  it("supports the maximum term of 600 months", () => {
    const input = terms({ termMonths: 600 });
    const schedule = amortiseLoan(input);

    expect(schedule.periods).toHaveLength(600);
    expect(schedule.totals.effectiveAnnualRate).not.toBeNull();
    expectScheduleInvariants(schedule, input);
  });

  it("clears the balance early when cent rounding over-amortises, never going negative", () => {
    const input = terms({
      initialPrincipal: new Decimal("1.00"),
      annualRate: new Decimal("3"),
      termMonths: 240,
    });
    const schedule = amortiseLoan(input);

    expect(schedule.totals.monthlyPayment.toFixed(2)).toBe("0.01");
    expect(schedule.periods[0].principal.toFixed(2)).toBe("0.01");
    expect(schedule.periods[99].closingBalance.toFixed(2)).toBe("0.00");
    expect(schedule.periods[100].totalPayment.toFixed(2)).toBe("0.00");
    expect(schedule.periods[239].principal.toFixed(2)).toBe("0.00");
    expect(schedule.totals.totalInterest.toFixed(2)).toBe("0.00");
    expectScheduleInvariants(schedule, input);
  });

  it("absorbs the residue on a long high-rate loan whose rounded annuity clears the balance before term", () => {
    const input = terms({
      initialPrincipal: new Decimal("1343752.07"),
      annualRate: new Decimal("96.0761"),
      termMonths: 245,
      interestOnlyMonths: 20,
      fees: new Decimal("2423.86"),
    });
    const schedule = amortiseLoan(input);

    expect(
      schedule.periods.some((period) => period.index < 244 && period.closingBalance.isZero()),
    ).toBe(true);
    expect(schedule.totals.effectiveAnnualRate).not.toBeNull();
    expectScheduleInvariants(schedule, input);
  });

  it("keeps every invariant over a grid of generated schedules", () => {
    const principals = ["1000.00", "200000.00"];
    const rates = ["0", "3.45", "19.99"];
    const termChoices = [1, 12, 60];
    const deferrals = [0, 2];
    const insurances: Array<Partial<LoanTerms> & Pick<LoanTerms, "insuranceMode">> = [
      { insuranceMode: "NONE" },
      {
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: new Decimal("12.50"),
      },
      { insuranceMode: "RATE_OF_PRINCIPAL", insuranceRate: new Decimal("0.36") },
      { insuranceMode: "RATE_OF_BALANCE", insuranceRate: new Decimal("0.36") },
    ];
    const seenInsurances = new Set<LoanTerms["insuranceMode"]>();
    let cursor = 0;

    for (const principal of principals) {
      for (const rate of rates) {
        for (const termMonths of termChoices) {
          for (const deferralChoice of deferrals) {
            const insurance = insurances[cursor % insurances.length];
            cursor += 1;
            seenInsurances.add(insurance.insuranceMode);
            const deferral = Math.min(deferralChoice, termMonths - 1);
            const input = terms({
              initialPrincipal: new Decimal(principal),
              annualRate: new Decimal(rate),
              termMonths,
              interestOnlyMonths: deferral,
              ...insurance,
            });
            expectScheduleInvariants(amortiseLoan(input), input);
          }
        }
      }
    }

    expect(seenInsurances.size).toBe(insurances.length);
  });

  it("is deterministic for the same input", () => {
    const input = terms();
    const first = amortiseLoan(input);
    const second = amortiseLoan(input);

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.totals.effectiveAnnualRate?.toFixed(4)).toBe("3.5051");
  });
});

describe("amortiseLoan — deferral", () => {
  it("pays interest only during the deferral, then amortises the full principal", () => {
    const input = terms({
      initialPrincipal: new Decimal("250000.00"),
      annualRate: new Decimal("3.45"),
      termMonths: 240,
      interestOnlyMonths: 12,
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: new Decimal("10.00"),
    });
    const schedule = amortiseLoan(input);

    for (const period of schedule.periods.slice(0, 12)) {
      expect(period.interestOnly).toBe(true);
      expect(period.principal.toFixed(2)).toBe("0.00");
      expect(period.interest.toFixed(2)).toBe("718.75");
      expect(period.insurance.toFixed(2)).toBe("10.00");
      expect(period.totalPayment.toFixed(2)).toBe("728.75");
      expect(period.closingBalance.toFixed(2)).toBe("250000.00");
    }

    expect(schedule.periods[12].interestOnly).toBe(false);
    expect(schedule.totals.monthlyPayment.toFixed(2)).toBe("1496.37");
    expect(schedule.periods[12].totalPayment.toFixed(2)).toBe("1506.37");
    expect(schedule.totals.totalInsurance.toFixed(2)).toBe("2400.00");
    expectScheduleInvariants(schedule, input);
  });

  it("pays zero during a zero-rate deferral and still spreads the principal over the remaining months", () => {
    const input = terms({
      initialPrincipal: new Decimal("1200.00"),
      annualRate: new Decimal("0"),
      termMonths: 14,
      interestOnlyMonths: 2,
    });
    const schedule = amortiseLoan(input);

    expect(schedule.periods[0].totalPayment.toFixed(2)).toBe("0.00");
    expect(schedule.periods[1].totalPayment.toFixed(2)).toBe("0.00");
    expect(schedule.periods[2].totalPayment.toFixed(2)).toBe("100.00");
    expect(schedule.periods[13].totalPayment.toFixed(2)).toBe("100.00");
    expectScheduleInvariants(schedule, input);
  });
});

describe("amortiseLoan — insurance modes", () => {
  const base = {
    initialPrincipal: new Decimal("25000.00"),
    annualRate: new Decimal("6.9"),
    termMonths: 60,
  };

  it("NONE charges no insurance", () => {
    const schedule = amortiseLoan(terms({ ...base, insuranceMode: "NONE" }));

    expect(schedule.periods[0].insurance.toFixed(2)).toBe("0.00");
    expect(schedule.periods[59].insurance.toFixed(2)).toBe("0.00");
    expect(schedule.totals.totalInsurance.toFixed(2)).toBe("0.00");
  });

  it("FIXED_MONTHLY charges the same amount on the first and last period", () => {
    const schedule = amortiseLoan(
      terms({
        ...base,
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: new Decimal("25.00"),
      }),
    );

    expect(schedule.periods[0].insurance.toFixed(2)).toBe("25.00");
    expect(schedule.periods[59].insurance.toFixed(2)).toBe("25.00");
    expect(schedule.totals.totalInsurance.toFixed(2)).toBe("1500.00");
  });

  it("RATE_OF_PRINCIPAL applies the annual rate to the initial principal every month", () => {
    const schedule = amortiseLoan(
      terms({
        ...base,
        insuranceMode: "RATE_OF_PRINCIPAL",
        insuranceRate: new Decimal("0.36"),
      }),
    );

    expect(schedule.periods[0].insurance.toFixed(2)).toBe("7.50");
    expect(schedule.periods[59].insurance.toFixed(2)).toBe("7.50");
    expect(schedule.totals.totalInsurance.toFixed(2)).toBe("450.00");
  });

  it("RATE_OF_BALANCE applies the annual rate to each period's opening balance", () => {
    const schedule = amortiseLoan(
      terms({
        ...base,
        insuranceMode: "RATE_OF_BALANCE",
        insuranceRate: new Decimal("0.36"),
      }),
    );

    expect(schedule.periods[0].insurance.toFixed(2)).toBe("7.50");
    expect(schedule.periods[59].openingBalance.toFixed(2)).toBe("491.13");
    expect(schedule.periods[59].insurance.toFixed(2)).toBe("0.15");
    expect(schedule.totals.totalInsurance.greaterThan(0)).toBe(true);
    expect(schedule.totals.totalInsurance.lessThan(450)).toBe(true);
  });
});

describe("amortiseLoan — fees and effective annual rate", () => {
  it("adds fees once to the total cost, never to a period", () => {
    const schedule = amortiseLoan(
      terms({
        initialPrincipal: new Decimal("25000.00"),
        annualRate: new Decimal("6.9"),
        termMonths: 60,
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: new Decimal("25.00"),
        fees: new Decimal("250.00"),
      }),
    );

    expect(schedule.totals.totalFees.toFixed(2)).toBe("250.00");
    expect(schedule.totals.totalCost.toFixed(2)).toBe(
      schedule.totals.totalInterest
        .plus(schedule.totals.totalInsurance)
        .plus("250.00")
        .toFixed(2),
    );
    expect(schedule.periods.every((period) => period.totalPayment.toFixed(2) !== "250.00")).toBe(
      true,
    );
  });

  it("computes the TAEG against an independent Newton calculation", () => {
    const input = terms({
      initialPrincipal: new Decimal("25000.00"),
      annualRate: new Decimal("6.9"),
      termMonths: 60,
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: new Decimal("25.00"),
      fees: new Decimal("250.00"),
    });
    const schedule = amortiseLoan(input);

    // Independent Newton solve of the same cashflows: 9.83955446… %.
    expect(schedule.totals.effectiveAnnualRate?.toFixed(4)).toBe("9.8396");

    const npvAtAnnual = (annualPercent: string): Decimal => {
      const monthlyRate = new Decimal(1)
        .plus(new Decimal(annualPercent).dividedBy(100))
        .pow(new Decimal(1).dividedBy(12))
        .minus(1);
      const presentValue = schedule.periods.reduce(
        (total, period) =>
          total.plus(
            period.totalPayment.dividedBy(
              new Decimal(1).plus(monthlyRate).pow(period.index + 1),
            ),
          ),
        new Decimal(0),
      );
      return presentValue.minus(input.initialPrincipal.minus(input.fees));
    };

    expect(npvAtAnnual("9.8396").abs().lessThan(new Decimal("0.05"))).toBe(true);
    expect(npvAtAnnual("9.8296").greaterThan(0)).toBe(true);
    expect(npvAtAnnual("9.8496").lessThan(0)).toBe(true);
  });

  it("reports the TAEG as unavailable when fees wipe out the sign change", () => {
    const schedule = amortiseLoan(
      terms({
        initialPrincipal: new Decimal("25000.00"),
        annualRate: new Decimal("6.9"),
        termMonths: 60,
        fees: new Decimal("25000.00"),
      }),
    );

    expect(schedule.totals.effectiveAnnualRate).toBeNull();
    expect(schedule.totals.totalFees.toFixed(2)).toBe("25000.00");
  });

  it("reports the TAEG as unavailable when fees exceed the principal", () => {
    const schedule = amortiseLoan(
      terms({
        initialPrincipal: new Decimal("1000.00"),
        annualRate: new Decimal("3"),
        termMonths: 12,
        fees: new Decimal("1500.00"),
      }),
    );

    expect(schedule.totals.effectiveAnnualRate).toBeNull();
  });
});

describe("amortiseLoan — due dates", () => {
  it("clamps the 31st to the last day of short months and handles leap years", () => {
    const schedule = amortiseLoan(
      terms({
        termMonths: 4,
        firstDueDate: new Date(Date.UTC(2028, 0, 31)),
        paymentDay: 31,
      }),
    );

    expect(schedule.periods.map((period) => period.dueDate.toISOString())).toEqual([
      "2028-01-31T00:00:00.000Z",
      "2028-02-29T00:00:00.000Z",
      "2028-03-31T00:00:00.000Z",
      "2028-04-30T00:00:00.000Z",
    ]);
  });

  it("clamps February in a non-leap year and honours a payment day different from the first due date", () => {
    const schedule = amortiseLoan(
      terms({
        termMonths: 3,
        firstDueDate: new Date(Date.UTC(2026, 0, 5)),
        paymentDay: 31,
      }),
    );

    expect(schedule.periods.map((period) => period.dueDate.toISOString())).toEqual([
      "2026-01-31T00:00:00.000Z",
      "2026-02-28T00:00:00.000Z",
      "2026-03-31T00:00:00.000Z",
    ]);
  });

  it("crosses the year boundary", () => {
    const schedule = amortiseLoan(
      terms({
        termMonths: 3,
        firstDueDate: new Date(Date.UTC(2026, 10, 15)),
        paymentDay: 15,
      }),
    );

    expect(schedule.periods.map((period) => period.dueDate.toISOString())).toEqual([
      "2026-11-15T00:00:00.000Z",
      "2026-12-15T00:00:00.000Z",
      "2027-01-15T00:00:00.000Z",
    ]);
  });
});

describe("groupPeriodsByYear", () => {
  it("groups periods by calendar year with subtotals", () => {
    const schedule = amortiseLoan(
      terms({
        initialPrincipal: new Decimal("25000.00"),
        annualRate: new Decimal("6.9"),
        termMonths: 4,
        firstDueDate: new Date(Date.UTC(2026, 10, 15)),
        paymentDay: 15,
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: new Decimal("10.00"),
      }),
    );
    const groups = groupPeriodsByYear(schedule.periods);

    expect(groups.map((group) => [group.year, group.periods.length])).toEqual([
      [2026, 2],
      [2027, 2],
    ]);
    expect(groups[0].subtotals.interest.toFixed(2)).toBe(
      schedule.periods[0].interest.plus(schedule.periods[1].interest).toFixed(2),
    );
    expect(groups[1].subtotals.principal.toFixed(2)).toBe(
      schedule.periods[2].principal.plus(schedule.periods[3].principal).toFixed(2),
    );
    expect(groups[0].subtotals.insurance.toFixed(2)).toBe("20.00");
    expect(sum(groups.map((group) => group.subtotals.totalPayment)).toFixed(2)).toBe(
      sum(schedule.periods.map((period) => period.totalPayment)).toFixed(2),
    );
  });

  it("returns no group for an empty schedule", () => {
    expect(groupPeriodsByYear([])).toEqual([]);
  });
});

describe("consistency with the Prévisions projection (schedule.ts)", () => {
  it("produces the same due dates, instalments and insurance as loanPaymentForMonth", () => {
    const firstDueDate = new Date(Date.UTC(2026, 0, 31));
    const loan: LoanSummary = {
      id: "loan-1",
      label: "Prêt de test",
      lender: null,
      notes: null,
      purpose: "CONSUMER",
      currency: "EUR",
      initialPrincipal: new Decimal("12000.00"),
      annualRate: new Decimal("3.45"),
      termMonths: 24,
      startDate: new Date(Date.UTC(2026, 0, 1)),
      firstDueDate,
      paymentDay: null,
      interestOnlyMonths: 2,
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: new Decimal("10.00"),
      insuranceRate: null,
      fees: new Decimal("0.00"),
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
    };
    const schedule = amortiseLoan(
      terms({
        initialPrincipal: loan.initialPrincipal,
        annualRate: loan.annualRate!,
        termMonths: loan.termMonths!,
        firstDueDate,
        paymentDay: resolvePaymentDay(firstDueDate, loan.paymentDay)!,
        interestOnlyMonths: loan.interestOnlyMonths,
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: loan.insuranceMonthlyAmount,
      }),
    );

    schedule.periods.forEach((period, index) => {
      const payment = loanPaymentForMonth(
        loan,
        period.dueDate.getUTCFullYear(),
        period.dueDate.getUTCMonth() + 1,
      );
      expect(payment).not.toBeNull();
      expect(payment?.date.toISOString()).toBe(period.dueDate.toISOString());
      expect(payment?.insurance?.toFixed(2)).toBe(period.insurance.toFixed(2));
      expect(payment?.complete).toBe(true);
      if (index < schedule.periods.length - 1) {
        expect(period.interest.plus(period.principal).toFixed(2)).toBe(
          payment?.instalment?.toFixed(2),
        );
      }
    });
    expect(schedule.totals.monthlyPayment.toFixed(2)).toBe("563.67");
  });
});

describe("invalid terms", () => {
  const reject = (overrides: Partial<LoanTerms>, field: keyof LoanTerms): void => {
    const input = terms(overrides);
    expect(() => amortiseLoan(input)).toThrow(InvalidLoanTermsError);
    try {
      amortiseLoan(input);
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidLoanTermsError);
      expect((error as InvalidLoanTermsError).issues.map((issue) => issue.field)).toContain(field);
    }
  };

  it("rejects negative and zero principal", () => {
    reject({ initialPrincipal: new Decimal("-100.00") }, "initialPrincipal");
    reject({ initialPrincipal: new Decimal("0.00") }, "initialPrincipal");
  });

  it("rejects a rate outside 0–100 and beyond four decimals", () => {
    reject({ annualRate: new Decimal("-0.01") }, "annualRate");
    reject({ annualRate: new Decimal("100.0001") }, "annualRate");
    reject({ annualRate: new Decimal("3.45001") }, "annualRate");
  });

  it("rejects a term of zero, above 600 or non-integer", () => {
    reject({ termMonths: 0 }, "termMonths");
    reject({ termMonths: 601 }, "termMonths");
    reject({ termMonths: 12.5 }, "termMonths");
  });

  it("rejects a payment day outside 1–31", () => {
    reject({ paymentDay: 0 }, "paymentDay");
    reject({ paymentDay: 32 }, "paymentDay");
    reject({ paymentDay: 15.5 }, "paymentDay");
  });

  it("rejects a deferral that leaves no amortising period", () => {
    reject({ termMonths: 12, interestOnlyMonths: 12 }, "interestOnlyMonths");
    reject({ termMonths: 12, interestOnlyMonths: 13 }, "interestOnlyMonths");
    reject({ interestOnlyMonths: -1 }, "interestOnlyMonths");
  });

  it("rejects missing or invalid insurance parameters", () => {
    reject({ insuranceMode: "FIXED_MONTHLY", insuranceMonthlyAmount: null }, "insuranceMonthlyAmount");
    reject(
      { insuranceMode: "FIXED_MONTHLY", insuranceMonthlyAmount: new Decimal("0.00") },
      "insuranceMonthlyAmount",
    );
    reject({ insuranceMode: "RATE_OF_PRINCIPAL", insuranceRate: null }, "insuranceRate");
    reject(
      { insuranceMode: "RATE_OF_BALANCE", insuranceRate: new Decimal("100.0001") },
      "insuranceRate",
    );
  });

  it("rejects negative fees and amounts with more than two decimals", () => {
    reject({ fees: new Decimal("-1.00") }, "fees");
    reject({ initialPrincipal: new Decimal("1000.001") }, "initialPrincipal");
    reject({ fees: new Decimal("12.345") }, "fees");
  });

  it("rejects an invalid date and an unsupported currency", () => {
    reject({ firstDueDate: new Date(Number.NaN) }, "firstDueDate");
    reject({ currency: "JPY" as Currency }, "currency");
  });

  it("rejects NaN and Infinity decimals with the typed error", () => {
    reject({ initialPrincipal: new Decimal(Number.NaN) }, "initialPrincipal");
    reject({ annualRate: new Decimal(Infinity) }, "annualRate");
    reject({ fees: new Decimal(Number.NaN) }, "fees");
    reject(
      { insuranceMode: "FIXED_MONTHLY", insuranceMonthlyAmount: new Decimal(Infinity) },
      "insuranceMonthlyAmount",
    );
  });

  it("never returns NaN or Infinity", () => {
    const schedule = amortiseLoan(terms());
    const serialised = JSON.stringify(schedule);
    expect(serialised).not.toContain("NaN");
    expect(serialised).not.toContain("Infinity");
  });
});

describe("loanTermsSchema", () => {
  it("accepts valid terms and keeps the engine result identical", () => {
    const input = terms({
      insuranceMode: "RATE_OF_BALANCE",
      insuranceRate: new Decimal("0.36"),
      fees: new Decimal("250.00"),
    });
    const parsed = loanTermsSchema.parse(input);

    expect(amortiseLoan(parsed).totals.monthlyPayment.toFixed(2)).toBe(
      amortiseLoan(input).totals.monthlyPayment.toFixed(2),
    );
  });

  it("rejects the same business rule violations as the engine", () => {
    const result = loanTermsSchema.safeParse(
      terms({ termMonths: 0, paymentDay: 32, fees: new Decimal("-5.00") }),
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path[0])).toEqual(
        expect.arrayContaining(["termMonths", "paymentDay", "fees"]),
      );
    }
  });

  it("rejects malformed types", () => {
    const result = loanTermsSchema.safeParse({
      ...terms(),
      initialPrincipal: "200000.00",
    });

    expect(result.success).toBe(false);
  });
});
