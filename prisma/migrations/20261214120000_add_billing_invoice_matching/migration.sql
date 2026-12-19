-- M16-03: invoice-to-project matching for imported billing documents.
--
-- Additive only: one optional reference column on "Project", one nullable project link
-- on "BillingInvoice", one enum and one append-only decision table. No existing row is
-- read or rewritten; existing projects keep a NULL billing reference and existing
-- imported invoices stay in review until matched.
-- Rollback: drop the decision table and the enum, then the two columns and their
-- indexes. Imported invoices return to the unmatched review list.

-- CreateEnum
CREATE TYPE "BillingMatchDecisionType" AS ENUM ('METADATA_MATCH', 'PARENT_INVOICE', 'CONFIRM', 'DISMISS');

-- AlterTable
ALTER TABLE "Project" ADD COLUMN "billingReference" TEXT;

-- AlterTable
ALTER TABLE "BillingInvoice" ADD COLUMN "projectId" TEXT;

-- CreateTable
CREATE TABLE "BillingInvoiceMatchDecision" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "projectId" TEXT,
    "decision" "BillingMatchDecisionType" NOT NULL,
    "basis" JSONB NOT NULL DEFAULT '{}',
    "actorId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingInvoiceMatchDecision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Project_workspaceId_billingReference_key" ON "Project"("workspaceId", "billingReference");

-- CreateIndex
CREATE INDEX "BillingInvoice_workspaceId_projectId_idx" ON "BillingInvoice"("workspaceId", "projectId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvoiceMatchDecision_invoiceId_decision_projectId_key" ON "BillingInvoiceMatchDecision"("invoiceId", "decision", "projectId");

-- CreateIndex
CREATE INDEX "BillingInvoiceMatchDecision_workspaceId_invoiceId_idx" ON "BillingInvoiceMatchDecision"("workspaceId", "invoiceId");

-- CreateIndex
CREATE INDEX "BillingInvoiceMatchDecision_invoiceId_decision_idx" ON "BillingInvoiceMatchDecision"("invoiceId", "decision");

-- AddForeignKey
ALTER TABLE "BillingInvoice" ADD CONSTRAINT "BillingInvoice_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoiceMatchDecision" ADD CONSTRAINT "BillingInvoiceMatchDecision_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoiceMatchDecision" ADD CONSTRAINT "BillingInvoiceMatchDecision_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "BillingInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoiceMatchDecision" ADD CONSTRAINT "BillingInvoiceMatchDecision_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoiceMatchDecision" ADD CONSTRAINT "BillingInvoiceMatchDecision_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
