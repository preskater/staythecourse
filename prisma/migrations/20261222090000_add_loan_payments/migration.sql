-- M21-03: read-only reconciliation of loan instalments with budget transactions.
--
-- Additive only: one join table. No transaction, account or loan row is read,
-- rewritten or deleted. `transactionId` is unique: a transaction settles at most one
-- loan instalment. `periodIndex` is nullable (null = linked to the loan without a
-- given instalment). Deleting either parent removes only the link:
--   * deleting a transaction cascades its LoanPayment rows away, reopening the period;
--   * deleting a loan cascades its LoanPayment rows away, leaving the transactions.
--
-- Rollback:
--   DROP TABLE "LoanPayment";
CREATE TABLE "LoanPayment" (
    "id" TEXT NOT NULL,
    "loanId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "periodIndex" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LoanPayment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LoanPayment_transactionId_key" ON "LoanPayment"("transactionId");
CREATE INDEX "LoanPayment_loanId_idx" ON "LoanPayment"("loanId");
CREATE INDEX "LoanPayment_loanId_periodIndex_idx" ON "LoanPayment"("loanId", "periodIndex");

ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "Loan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LoanPayment" ADD CONSTRAINT "LoanPayment_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
