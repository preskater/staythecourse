import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * M21-06 migration invariants.
 *
 * The suite runs without a database, so the migration itself is the contract: the
 * legacy-compatible columns on Loan are additive, `legacyPropertyLoanId` is unique so
 * the backfill is re-runnable, and `PropertyLoan` (the rollback path) along with every
 * other table is left untouched.
 */
const SQL = readFileSync(
  join(
    process.cwd(),
    "prisma/migrations/20261223090000_add_legacy_loan_fields/migration.sql",
  ),
  "utf8",
);

describe("invariant: legacy loan fields migration", () => {
  it("adds the four nullable legacy-compatible columns to Loan", () => {
    expect(SQL).toContain('ALTER TABLE "Loan" ADD COLUMN "legacyPropertyLoanId" TEXT;');
    expect(SQL).toContain('ALTER TABLE "Loan" ADD COLUMN "endDate" DATE;');
    expect(SQL).toContain(
      'ALTER TABLE "Loan" ADD COLUMN "recordedPaymentAmount" DECIMAL(18,2);',
    );
    expect(SQL).toContain(
      'ALTER TABLE "Loan" ADD COLUMN "recordedInsuranceAmount" DECIMAL(18,2);',
    );
  });

  it("makes legacyPropertyLoanId unique and indexes the property lookup", () => {
    expect(SQL).toContain(
      'CREATE UNIQUE INDEX "Loan_legacyPropertyLoanId_key" ON "Loan"("legacyPropertyLoanId");',
    );
    expect(SQL).toContain(
      'CREATE INDEX "Loan_workspaceId_propertyId_idx" ON "Loan"("workspaceId", "propertyId");',
    );
  });

  it("leaves PropertyLoan and every other table untouched, with a documented rollback", () => {
    expect(SQL).not.toMatch(/ALTER TABLE "(PropertyLoan|Transaction|Property)"/);
    expect(SQL).not.toMatch(/DROP TABLE/);
    expect(SQL).toContain('DROP COLUMN "legacyPropertyLoanId"');
    expect(SQL).not.toMatch(/INSERT INTO|UPDATE "|DELETE FROM/);
  });
});
