import Decimal from "decimal.js";
import { describe, expect, it, vi } from "vitest";
import {
  backfillLegacyPropertyLoans,
  toBackfilledLoan,
  type BackfilledLoanData,
  type LegacyBackfillPrisma,
  type LegacyPropertyLoanRow,
} from "./legacy-backfill";

/** Fictitious legacy PropertyLoan rows only. */
function legacyLoan(overrides: Partial<LegacyPropertyLoanRow> = {}): LegacyPropertyLoanRow {
  return {
    id: "legacy-loan-1",
    propertyId: "property-1",
    label: "Crédit immobilier de test",
    currency: "EUR",
    initialPrincipal: new Decimal("250000.00"),
    outstandingBalance: new Decimal("198500.00"),
    balanceAsOf: new Date(Date.UTC(2026, 0, 1)),
    interestRate: new Decimal("3.45"),
    termMonths: 240,
    paymentAmount: new Decimal("1250.00"),
    insuranceAmount: new Decimal("45.00"),
    startDate: new Date(Date.UTC(2021, 5, 1)),
    endDate: new Date(Date.UTC(2041, 5, 1)),
    notes: "Note fictive",
    createdAt: new Date(Date.UTC(2021, 5, 2, 10, 0)),
    updatedAt: new Date(Date.UTC(2026, 0, 2, 11, 0)),
    property: { workspaceId: "ws-1" },
    ...overrides,
  };
}

describe("toBackfilledLoan", () => {
  it("maps a full legacy row field by field into the registry", () => {
    const row = legacyLoan();

    expect(toBackfilledLoan(row)).toEqual({
      workspaceId: "ws-1",
      userId: null,
      label: "Crédit immobilier de test",
      lender: null,
      notes: "Note fictive",
      purpose: "REAL_ESTATE_INVESTMENT",
      currency: "EUR",
      initialPrincipal: "250000.00",
      annualRate: "3.4500",
      termMonths: 240,
      startDate: row.startDate,
      firstDueDate: null,
      paymentDay: null,
      interestOnlyMonths: 0,
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: "45.00",
      insuranceRate: null,
      fees: null,
      propertyId: "property-1",
      outstandingBalance: "198500.00",
      balanceAsOf: row.balanceAsOf,
      archivedAt: null,
      endDate: row.endDate,
      recordedPaymentAmount: "1250.00",
      recordedInsuranceAmount: "45.00",
      legacyPropertyLoanId: "legacy-loan-1",
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  });

  it("keeps a partial legacy row partial: nulls stay unknown, never zero", () => {
    const mapped = toBackfilledLoan(
      legacyLoan({
        id: "legacy-partial",
        interestRate: null,
        termMonths: null,
        paymentAmount: null,
        insuranceAmount: null,
        outstandingBalance: null,
        balanceAsOf: null,
        startDate: null,
        endDate: null,
        notes: null,
      }),
    );

    expect(mapped.annualRate).toBeNull();
    expect(mapped.termMonths).toBeNull();
    expect(mapped.recordedPaymentAmount).toBeNull();
    expect(mapped.recordedInsuranceAmount).toBeNull();
    expect(mapped.insuranceMode).toBeNull();
    expect(mapped.insuranceMonthlyAmount).toBeNull();
    expect(mapped.outstandingBalance).toBeNull();
    expect(mapped.balanceAsOf).toBeNull();
    expect(mapped.startDate).toBeNull();
    expect(mapped.endDate).toBeNull();
    expect(mapped.notes).toBeNull();
    expect(mapped.firstDueDate).toBeNull();
    expect(mapped.legacyPropertyLoanId).toBe("legacy-partial");
  });

  it("keeps a rate within 0–100 and turns an invalid legacy rate into unknown", () => {
    expect(toBackfilledLoan(legacyLoan({ interestRate: new Decimal("0") })).annualRate).toBe(
      "0.0000",
    );
    expect(
      toBackfilledLoan(legacyLoan({ interestRate: new Decimal("100") })).annualRate,
    ).toBe("100.0000");
    expect(
      toBackfilledLoan(legacyLoan({ interestRate: new Decimal("100.01") })).annualRate,
    ).toBeNull();
    expect(
      toBackfilledLoan(legacyLoan({ interestRate: new Decimal("-1") })).annualRate,
    ).toBeNull();
  });

  it("maps a zero insurance amount to an explicit NONE with a recorded zero", () => {
    const mapped = toBackfilledLoan(legacyLoan({ insuranceAmount: new Decimal("0") }));

    expect(mapped.insuranceMode).toBe("NONE");
    expect(mapped.insuranceMonthlyAmount).toBeNull();
    expect(mapped.recordedInsuranceAmount).toBe("0.00");
  });

  it("maps each of several loans on one property separately, never aggregated", () => {
    const first = toBackfilledLoan(legacyLoan({ id: "legacy-1" }));
    const second = toBackfilledLoan(
      legacyLoan({
        id: "legacy-2",
        initialPrincipal: new Decimal("50000.00"),
        paymentAmount: new Decimal("300.00"),
      }),
    );

    expect(first.legacyPropertyLoanId).toBe("legacy-1");
    expect(second.legacyPropertyLoanId).toBe("legacy-2");
    expect(first.propertyId).toBe(second.propertyId);
    expect(second.initialPrincipal).toBe("50000.00");
    expect(second.recordedPaymentAmount).toBe("300.00");
  });

  it("resolves the workspace from the property, isolating workspaces", () => {
    const fromFirst = toBackfilledLoan(legacyLoan({ property: { workspaceId: "ws-a" } }));
    const fromSecond = toBackfilledLoan(legacyLoan({ property: { workspaceId: "ws-b" } }));

    expect(fromFirst.workspaceId).toBe("ws-a");
    expect(fromSecond.workspaceId).toBe("ws-b");
    expect(fromFirst.userId).toBeNull();
  });
});

describe("backfillLegacyPropertyLoans", () => {
  function fakePrisma(rows: LegacyPropertyLoanRow[]) {
    const inserted = new Map<string, BackfilledLoanData>();
    const createMany = vi.fn(
      async (args: { data: BackfilledLoanData[]; skipDuplicates: true }) => {
        let count = 0;
        for (const data of args.data) {
          if (args.skipDuplicates && inserted.has(data.legacyPropertyLoanId)) {
            continue;
          }
          inserted.set(data.legacyPropertyLoanId, data);
          count += 1;
        }
        return { count };
      },
    );
    const prisma: LegacyBackfillPrisma = {
      propertyLoan: {
        findMany: vi.fn(async () => rows),
      },
      loan: { createMany },
    };
    return { prisma, createMany, inserted };
  }

  it("is re-runnable: two runs leave the same row count and no duplicates", async () => {
    const rows = [
      legacyLoan({ id: "legacy-1" }),
      legacyLoan({ id: "legacy-2", interestRate: null, termMonths: null }),
    ];
    const { prisma, createMany, inserted } = fakePrisma(rows);

    const first = await backfillLegacyPropertyLoans(prisma);
    const second = await backfillLegacyPropertyLoans(prisma);

    expect(first).toEqual({ read: 2, inserted: 2 });
    expect(second).toEqual({ read: 2, inserted: 0 });
    expect(inserted.size).toBe(2);
    expect(createMany).toHaveBeenCalledTimes(2);
    expect(createMany.mock.calls[0][0].skipDuplicates).toBe(true);
    expect(createMany.mock.calls[0][0].data).toHaveLength(2);
    expect(createMany.mock.calls[1][0].skipDuplicates).toBe(true);
    expect(prisma.propertyLoan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { id: "asc" } }),
    );
  });

  it("does nothing when there is no legacy loan", async () => {
    const { prisma, createMany } = fakePrisma([]);

    expect(await backfillLegacyPropertyLoans(prisma)).toEqual({ read: 0, inserted: 0 });
    expect(createMany).not.toHaveBeenCalled();
  });
});
