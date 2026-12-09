-- CreateEnum
CREATE TYPE "QuotePaymentMethod" AS ENUM ('BANK_TRANSFER', 'CARD', 'CHEQUE', 'CASH', 'DIRECT_DEBIT', 'OTHER');

-- AlterTable
ALTER TABLE "Quote" ADD COLUMN     "paymentAccountId" TEXT,
ADD COLUMN     "paymentAccountSnapshot" JSONB,
ADD COLUMN     "paymentMethod" "QuotePaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER';

-- AlterTable
ALTER TABLE "SellerSetting" ADD COLUMN     "defaultPaymentAccountId" TEXT,
ADD COLUMN     "defaultPaymentMethod" "QuotePaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER';

-- CreateTable
CREATE TABLE "PaymentAccount" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "bankName" TEXT,
    "iban" TEXT,
    "bic" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PaymentAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PaymentAccount_workspaceId_idx" ON "PaymentAccount"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentAccount_workspaceId_label_key" ON "PaymentAccount"("workspaceId", "label");

-- Backfill: the single legacy bank block becomes the workspace's first account and
-- default, so existing quotes keep printing the same bank details. The legacy columns
-- stay on SellerSetting as a fallback for quotes issued before this migration.
INSERT INTO "PaymentAccount" ("id", "workspaceId", "label", "bankName", "iban", "bic", "createdAt", "updatedAt")
SELECT 'pa-' || "workspaceId", "workspaceId", 'Compte principal', "bankName", "iban", "bic", now(), now()
FROM "SellerSetting"
WHERE "bankName" IS NOT NULL OR "iban" IS NOT NULL OR "bic" IS NOT NULL;

UPDATE "SellerSetting"
SET "defaultPaymentAccountId" = 'pa-' || "workspaceId"
WHERE EXISTS (
  SELECT 1 FROM "PaymentAccount" WHERE "PaymentAccount"."id" = 'pa-' || "SellerSetting"."workspaceId"
);

-- AddForeignKey
ALTER TABLE "SellerSetting" ADD CONSTRAINT "SellerSetting_defaultPaymentAccountId_fkey" FOREIGN KEY ("defaultPaymentAccountId") REFERENCES "PaymentAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAccount" ADD CONSTRAINT "PaymentAccount_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_paymentAccountId_fkey" FOREIGN KEY ("paymentAccountId") REFERENCES "PaymentAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
