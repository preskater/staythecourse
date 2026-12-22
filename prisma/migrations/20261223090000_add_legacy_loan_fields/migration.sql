-- M21-06: legacy-compatible fields on the unified Loan registry.
--
-- Additive only: four nullable columns and two indexes on "Loan". No row of
-- "PropertyLoan", "Transaction" or any other table is read, rewritten or deleted:
-- "PropertyLoan" stays the untouched rollback path. The data backfill runs separately
-- through `npm run db:backfill-loans` (re-runnable, ON CONFLICT DO NOTHING through the
-- unique "legacyPropertyLoanId" index).
--
-- Rollback:
--   DROP INDEX "Loan_workspaceId_propertyId_idx";
--   DROP INDEX "Loan_legacyPropertyLoanId_key";
--   ALTER TABLE "Loan"
--     DROP COLUMN "recordedInsuranceAmount",
--     DROP COLUMN "recordedPaymentAmount",
--     DROP COLUMN "endDate",
--     DROP COLUMN "legacyPropertyLoanId";
ALTER TABLE "Loan" ADD COLUMN "legacyPropertyLoanId" TEXT;
ALTER TABLE "Loan" ADD COLUMN "endDate" DATE;
ALTER TABLE "Loan" ADD COLUMN "recordedPaymentAmount" DECIMAL(18,2);
ALTER TABLE "Loan" ADD COLUMN "recordedInsuranceAmount" DECIMAL(18,2);

CREATE UNIQUE INDEX "Loan_legacyPropertyLoanId_key" ON "Loan"("legacyPropertyLoanId");
CREATE INDEX "Loan_workspaceId_propertyId_idx" ON "Loan"("workspaceId", "propertyId");
