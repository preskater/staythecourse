-- M16-02: Stripe read-only billing import (connections + provider snapshots).
--
-- Additive only: five enums and six tables. No existing row is read or rewritten.
-- Imported records are provider snapshots, separate from "RevenueDocument": project
-- matching (M16-03) is what links them to revenue later.
-- The connection holds ciphertext only; a revoked row has NULL ciphertext.
-- Rollback: drop the six tables and the five enums; imported data can be re-read from
-- the provider (the restricted key is entered again because its ciphertext is dropped).

-- CreateEnum
CREATE TYPE "BillingConnectionStatus" AS ENUM ('VALID', 'INVALID', 'REVOKED');

-- CreateEnum
CREATE TYPE "BillingInvoiceKind" AS ENUM ('INVOICE', 'CREDIT_NOTE');

-- CreateEnum
CREATE TYPE "BillingInvoiceStatus" AS ENUM ('DRAFT', 'OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE');

-- CreateEnum
CREATE TYPE "BillingPaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "BillingRefundStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "BillingConnection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "instanceUrl" TEXT NOT NULL DEFAULT '',
    "credentialsCiphertext" TEXT,
    "accountLabel" TEXT,
    "grantedScopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "scopesReported" BOOLEAN NOT NULL DEFAULT false,
    "live" BOOLEAN NOT NULL DEFAULT false,
    "status" "BillingConnectionStatus" NOT NULL DEFAULT 'VALID',
    "lastValidatedAt" TIMESTAMPTZ(3),
    "lastValidationError" TEXT,
    "credentialUpdatedAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "lastSyncedAt" TIMESTAMPTZ(3),
    "lastSyncError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingConnection_pkey" PRIMARY KEY ("id"),
    -- A revoked connection never keeps a secret.
    CONSTRAINT "BillingConnection_revoked_has_no_secret" CHECK ("status" <> 'REVOKED' OR "credentialsCiphertext" IS NULL)
);

-- CreateTable
CREATE TABLE "BillingCustomer" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "instanceUrl" TEXT NOT NULL DEFAULT '',
    "externalId" TEXT NOT NULL,
    "sourceUrl" TEXT,
    "name" TEXT,
    "providerCreatedAt" TIMESTAMPTZ(3) NOT NULL,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingCustomer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingInvoice" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "instanceUrl" TEXT NOT NULL DEFAULT '',
    "externalId" TEXT NOT NULL,
    "sourceUrl" TEXT,
    "kind" "BillingInvoiceKind" NOT NULL,
    "creditNoteForExternalId" TEXT,
    "customerExternalId" TEXT,
    "number" TEXT,
    "status" "BillingInvoiceStatus" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "total" DECIMAL(24,10) NOT NULL,
    "tax" DECIMAL(24,10),
    "amountPaid" DECIMAL(24,10) NOT NULL,
    "amountDue" DECIMAL(24,10) NOT NULL,
    "issuedAt" TIMESTAMPTZ(3),
    "dueAt" TIMESTAMPTZ(3),
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingInvoiceLine" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "externalId" TEXT NOT NULL,
    "description" TEXT,
    "quantity" DECIMAL(24,10),
    "amount" DECIMAL(24,10) NOT NULL,
    "periodStart" TIMESTAMPTZ(3),
    "periodEnd" TIMESTAMPTZ(3),

    CONSTRAINT "BillingInvoiceLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingPayment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "instanceUrl" TEXT NOT NULL DEFAULT '',
    "externalId" TEXT NOT NULL,
    "sourceUrl" TEXT,
    "invoiceExternalId" TEXT,
    "customerExternalId" TEXT,
    "status" "BillingPaymentStatus" NOT NULL,
    "amount" DECIMAL(24,10) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "providerCreatedAt" TIMESTAMPTZ(3) NOT NULL,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingRefund" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "instanceUrl" TEXT NOT NULL DEFAULT '',
    "externalId" TEXT NOT NULL,
    "sourceUrl" TEXT,
    "paymentExternalId" TEXT NOT NULL,
    "invoiceExternalId" TEXT,
    "status" "BillingRefundStatus" NOT NULL,
    "amount" DECIMAL(24,10) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "providerCreatedAt" TIMESTAMPTZ(3) NOT NULL,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingRefund_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BillingConnection_workspaceId_provider_instanceUrl_key" ON "BillingConnection"("workspaceId", "provider", "instanceUrl");

-- CreateIndex
CREATE INDEX "BillingConnection_workspaceId_idx" ON "BillingConnection"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingCustomer_connectionId_externalId_key" ON "BillingCustomer"("connectionId", "externalId");

-- CreateIndex
CREATE INDEX "BillingCustomer_workspaceId_connectionId_idx" ON "BillingCustomer"("workspaceId", "connectionId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvoice_connectionId_externalId_key" ON "BillingInvoice"("connectionId", "externalId");

-- CreateIndex
CREATE INDEX "BillingInvoice_workspaceId_connectionId_idx" ON "BillingInvoice"("workspaceId", "connectionId");

-- CreateIndex
CREATE INDEX "BillingInvoice_workspaceId_kind_idx" ON "BillingInvoice"("workspaceId", "kind");

-- CreateIndex
CREATE INDEX "BillingInvoice_workspaceId_issuedAt_idx" ON "BillingInvoice"("workspaceId", "issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvoiceLine_invoiceId_externalId_key" ON "BillingInvoiceLine"("invoiceId", "externalId");

-- CreateIndex
CREATE INDEX "BillingInvoiceLine_invoiceId_idx" ON "BillingInvoiceLine"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingPayment_connectionId_externalId_key" ON "BillingPayment"("connectionId", "externalId");

-- CreateIndex
CREATE INDEX "BillingPayment_workspaceId_connectionId_providerCreatedAt_idx" ON "BillingPayment"("workspaceId", "connectionId", "providerCreatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "BillingRefund_connectionId_externalId_key" ON "BillingRefund"("connectionId", "externalId");

-- CreateIndex
CREATE INDEX "BillingRefund_workspaceId_connectionId_providerCreatedAt_idx" ON "BillingRefund"("workspaceId", "connectionId", "providerCreatedAt");

-- AddForeignKey
ALTER TABLE "BillingConnection" ADD CONSTRAINT "BillingConnection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingCustomer" ADD CONSTRAINT "BillingCustomer_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingCustomer" ADD CONSTRAINT "BillingCustomer_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BillingConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoice" ADD CONSTRAINT "BillingInvoice_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoice" ADD CONSTRAINT "BillingInvoice_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BillingConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoiceLine" ADD CONSTRAINT "BillingInvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "BillingInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingPayment" ADD CONSTRAINT "BillingPayment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingPayment" ADD CONSTRAINT "BillingPayment_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BillingConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingRefund" ADD CONSTRAINT "BillingRefund_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingRefund" ADD CONSTRAINT "BillingRefund_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BillingConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
