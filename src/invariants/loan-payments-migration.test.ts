import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * M21-03 migration invariants.
 *
 * The suite runs without a database, so the migration itself is the contract: a
 * transaction settles at most one loan, deleting either parent removes only the link,
 * and no existing loan, transaction or account row is rewritten.
 */
const SQL = readFileSync(
  join(
    process.cwd(),
    "prisma/migrations/20261222090000_add_loan_payments/migration.sql",
  ),
  "utf8",
);

describe("invariant: loan payments migration", () => {
  it("creates the join table with a unique transaction and the documented indexes", () => {
    expect(SQL).toContain('CREATE TABLE "LoanPayment"');
    expect(SQL).toContain(
      'CREATE UNIQUE INDEX "LoanPayment_transactionId_key" ON "LoanPayment"("transactionId");',
    );
    expect(SQL).toContain(
      'CREATE INDEX "LoanPayment_loanId_idx" ON "LoanPayment"("loanId");',
    );
    expect(SQL).toContain(
      'CREATE INDEX "LoanPayment_loanId_periodIndex_idx" ON "LoanPayment"("loanId", "periodIndex");',
    );
  });

  it("cascades both parents so deleting a transaction or a loan removes only the link", () => {
    expect(SQL).toContain(
      'ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "Loan"("id") ON DELETE CASCADE ON UPDATE CASCADE;',
    );
    expect(SQL).toContain(
      'ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;',
    );
  });

  it("is additive: no existing table is altered and the rollback drops the join table only", () => {
    expect(SQL).not.toMatch(/ALTER TABLE "(Transaction|Loan|Account)"/);
    expect(SQL).toContain('DROP TABLE "LoanPayment";');
  });
});
