import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { amortiseLoan, type LoanTerms } from "./amortisation";
import { buildLoanScheduleCsv } from "./schedule-csv";

const HEADER =
  "periode,date_echeance,solde_initial,interets,capital,assurance,echeance,solde_final,frais_dossier,cout_total,mensualite,taeg";

function terms(overrides: Partial<LoanTerms> = {}): LoanTerms {
  return {
    initialPrincipal: new Decimal("25000.00"),
    annualRate: new Decimal("6.9"),
    termMonths: 60,
    firstDueDate: new Date(Date.UTC(2026, 0, 5)),
    paymentDay: 5,
    interestOnlyMonths: 0,
    insuranceMode: "FIXED_MONTHLY",
    insuranceMonthlyAmount: new Decimal("25.00"),
    insuranceRate: null,
    fees: new Decimal("250.00"),
    currency: "EUR",
    ...overrides,
  };
}

function linesOf(csv: string): string[] {
  return csv.split("\r\n");
}

describe("buildLoanScheduleCsv", () => {
  it("exports one row per period plus a consistent TOTAL row with the loan totals", () => {
    const schedule = amortiseLoan(terms());
    const { csv, rowCount } = buildLoanScheduleCsv(schedule, { feesKnown: true });
    const lines = linesOf(csv);

    expect(rowCount).toBe(60);
    expect(lines).toHaveLength(1 + 60 + 1);
    expect(lines[0]).toBe(HEADER);
    expect(lines[1]).toBe(
      "1,2026-01-05,25000.00,143.75,350.10,25.00,518.85,24649.90,,,,",
    );
    expect(lines[60]).toBe(
      "60,2030-12-05,491.13,2.82,491.13,25.00,518.95,0.00,,,,",
    );
    expect(lines[61]).toBe(
      "TOTAL,,,4631.10,25000.00,1500.00,31131.10,,250.00,6381.10,493.85,9.8396",
    );
  });

  it("keeps the totals row equal to the sum of the period rows", () => {
    const schedule = amortiseLoan(terms({ termMonths: 36, fees: new Decimal("0.00") }));
    const lines = linesOf(buildLoanScheduleCsv(schedule, { feesKnown: true }).csv);
    const periodLines = lines.slice(1, -1);
    const total = lines[lines.length - 1].split(",");

    const sum = (column: number): string =>
      periodLines
        .reduce((acc, line) => acc.plus(line.split(",")[column]), new Decimal(0))
        .toFixed(2);

    expect(total[0]).toBe("TOTAL");
    expect(total[3]).toBe(sum(3)); // interest
    expect(total[4]).toBe(sum(4)); // principal
    expect(total[5]).toBe(sum(5)); // insurance
    expect(total[6]).toBe(sum(6)); // payments
    expect(periodLines[periodLines.length - 1].split(",")[7]).toBe("0.00");
  });

  it("handles a zero-rate loan: no interest, exact principal, closing 0.00", () => {
    const schedule = amortiseLoan(
      terms({
        initialPrincipal: new Decimal("120000.00"),
        annualRate: new Decimal("0"),
        termMonths: 120,
        insuranceMode: "NONE",
        insuranceMonthlyAmount: null,
        fees: new Decimal("0.00"),
      }),
    );
    const { csv, rowCount } = buildLoanScheduleCsv(schedule, { feesKnown: true });
    const lines = linesOf(csv);

    expect(rowCount).toBe(120);
    expect(lines).toHaveLength(122);
    expect(lines[1]).toBe(
      "1,2026-01-05,120000.00,0.00,1000.00,0.00,1000.00,119000.00,,,,",
    );
    expect(lines[121]).toBe(
      "TOTAL,,,0.00,120000.00,0.00,120000.00,,0.00,0.00,1000.00,0.0000",
    );
  });

  it("leaves an unavailable effective rate empty rather than zero", () => {
    const schedule = amortiseLoan(
      terms({
        initialPrincipal: new Decimal("1000.00"),
        annualRate: new Decimal("3"),
        termMonths: 12,
        insuranceMode: "NONE",
        insuranceMonthlyAmount: null,
        fees: new Decimal("1000.00"),
      }),
    );
    const lines = linesOf(buildLoanScheduleCsv(schedule, { feesKnown: true }).csv);

    const cells = lines[lines.length - 1].split(",");
    expect(cells[11]).toBe("");
    expect(cells[cells.length - 2]).toBe("84.69");
  });

  it("leaves fees, total cost and TAEG empty when fees were not recorded", () => {
    const schedule = amortiseLoan(terms());
    const lines = linesOf(
      buildLoanScheduleCsv(schedule, { feesKnown: false }).csv,
    );

    expect(lines[1]).toBe(
      "1,2026-01-05,25000.00,143.75,350.10,25.00,518.85,24649.90,,,,",
    );
    expect(lines[61]).toBe(
      "TOTAL,,,4631.10,25000.00,1500.00,31131.10,,,,493.85,",
    );
  });
});
