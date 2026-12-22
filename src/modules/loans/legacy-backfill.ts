import Decimal from "decimal.js";
import { assertCurrency, type Currency } from "@/lib/money";
import type { LoanInsuranceMode } from "./domain";

/**
 * PropertyLoan → Loan backfill (M21-06).
 *
 * Pure field mapping plus a tiny runner. The legacy `PropertyLoan` rows are read,
 * never modified: they stay the rollback path. Each legacy loan becomes exactly one
 * registry `Loan` with `legacyPropertyLoanId` set; the unique index on that column and
 * `skipDuplicates` (ON CONFLICT DO NOTHING) make the run re-runnable without creating
 * duplicates.
 *
 * Field mapping (documented once, in the PR and the operator runbook):
 *
 * - `workspaceId` comes from the property, never from a legacy author column;
 * - `purpose = REAL_ESTATE_INVESTMENT`, `propertyId`, `label`, `notes`, `currency`,
 *   `initialPrincipal`, `outstandingBalance`, `balanceAsOf`, `startDate`, `endDate`,
 *   `termMonths`, `createdAt`, `updatedAt` are copied;
 * - `interestRate` → `annualRate` when it lies in 0–100 (the registry range); a legacy
 *   value outside that range becomes `null` (unknown), never coerced;
 * - `paymentAmount` → `recordedPaymentAmount`; `insuranceAmount` →
 *   `recordedInsuranceAmount` and, when present, `insuranceMode = FIXED_MONTHLY` with
 *   `insuranceMonthlyAmount` set (a missing amount stays `insuranceMode = null`, never
 *   `NONE`);
 * - `firstDueDate`, `paymentDay`, `fees`, `lender`, `insuranceRate`, `userId` and
 *   `archivedAt` stay `null`; `interestOnlyMonths = 0`; `legacyPropertyLoanId` is the
 *   legacy id.
 */

type DecimalLike = { toString(): string };

export type LegacyPropertyLoanRow = {
  id: string;
  propertyId: string;
  label: string;
  currency: string;
  initialPrincipal: DecimalLike;
  outstandingBalance: DecimalLike | null;
  balanceAsOf: Date | null;
  interestRate: DecimalLike | null;
  termMonths: number | null;
  paymentAmount: DecimalLike | null;
  insuranceAmount: DecimalLike | null;
  startDate: Date | null;
  endDate: Date | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
  property: { workspaceId: string };
};

export const LEGACY_PROPERTY_LOAN_SELECT = {
  id: true,
  propertyId: true,
  label: true,
  currency: true,
  initialPrincipal: true,
  outstandingBalance: true,
  balanceAsOf: true,
  interestRate: true,
  termMonths: true,
  paymentAmount: true,
  insuranceAmount: true,
  startDate: true,
  endDate: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  property: { select: { workspaceId: true } },
} as const;

export type BackfilledLoanData = {
  workspaceId: string;
  userId: null;
  label: string;
  lender: null;
  notes: string | null;
  purpose: "REAL_ESTATE_INVESTMENT";
  currency: Currency;
  initialPrincipal: string;
  annualRate: string | null;
  termMonths: number | null;
  startDate: Date | null;
  firstDueDate: null;
  paymentDay: null;
  interestOnlyMonths: 0;
  insuranceMode: LoanInsuranceMode | null;
  insuranceMonthlyAmount: string | null;
  insuranceRate: null;
  fees: null;
  propertyId: string;
  outstandingBalance: string | null;
  balanceAsOf: Date | null;
  archivedAt: null;
  endDate: Date | null;
  recordedPaymentAmount: string | null;
  recordedInsuranceAmount: string | null;
  legacyPropertyLoanId: string;
  createdAt: Date;
  updatedAt: Date;
};

function fixed(value: DecimalLike | null): string | null {
  return value === null ? null : new Decimal(value.toString()).toFixed(2);
}

function annualRateOf(interestRate: DecimalLike | null): string | null {
  if (interestRate === null) {
    return null;
  }
  const rate = new Decimal(interestRate.toString());
  if (rate.isNegative() || rate.greaterThan(100) || !rate.isFinite()) {
    return null;
  }
  return rate.toFixed(4);
}

export function toBackfilledLoan(row: LegacyPropertyLoanRow): BackfilledLoanData {
  const insuranceAmount = fixed(row.insuranceAmount);
  const insuranceDecimal =
    row.insuranceAmount === null ? null : new Decimal(row.insuranceAmount.toString());
  const insuranceMode: LoanInsuranceMode | null =
    insuranceDecimal === null
      ? null
      : insuranceDecimal.isZero()
        ? "NONE"
        : insuranceDecimal.greaterThan(0)
          ? "FIXED_MONTHLY"
          : null;

  return {
    workspaceId: row.property.workspaceId,
    userId: null,
    label: row.label,
    lender: null,
    notes: row.notes,
    purpose: "REAL_ESTATE_INVESTMENT",
    currency: assertCurrency(row.currency),
    initialPrincipal: new Decimal(row.initialPrincipal.toString()).toFixed(2),
    annualRate: annualRateOf(row.interestRate),
    termMonths: row.termMonths,
    startDate: row.startDate,
    firstDueDate: null,
    paymentDay: null,
    interestOnlyMonths: 0,
    insuranceMode,
    insuranceMonthlyAmount: insuranceMode === "FIXED_MONTHLY" ? insuranceAmount : null,
    insuranceRate: null,
    fees: null,
    propertyId: row.propertyId,
    outstandingBalance: fixed(row.outstandingBalance),
    balanceAsOf: row.balanceAsOf,
    archivedAt: null,
    endDate: row.endDate,
    recordedPaymentAmount: fixed(row.paymentAmount),
    recordedInsuranceAmount: insuranceAmount,
    legacyPropertyLoanId: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The two Prisma delegates the backfill needs; kept structural for tests. */
export type LegacyBackfillPrisma = {
  propertyLoan: {
    findMany(args: {
      select: typeof LEGACY_PROPERTY_LOAN_SELECT;
      orderBy: { id: "asc" };
    }): Promise<LegacyPropertyLoanRow[]>;
  };
  loan: {
    createMany(args: {
      data: BackfilledLoanData[];
      skipDuplicates: true;
    }): Promise<{ count: number }>;
  };
};

/**
 * Copies every legacy property loan into the registry.
 *
 * Returns counts only (read / inserted); callers log nothing else — never an amount
 * or a property address. Running it twice inserts nothing the second time.
 */
export async function backfillLegacyPropertyLoans(
  prisma: LegacyBackfillPrisma,
): Promise<{ read: number; inserted: number }> {
  const rows = await prisma.propertyLoan.findMany({
    select: LEGACY_PROPERTY_LOAN_SELECT,
    orderBy: { id: "asc" },
  });

  if (rows.length === 0) {
    return { read: 0, inserted: 0 };
  }

  const { count } = await prisma.loan.createMany({
    data: rows.map(toBackfilledLoan),
    skipDuplicates: true,
  });

  return { read: rows.length, inserted: count };
}
