/*
  Replaces the unmerged estimate-version feature (M10-04) with the quote editor.
  The development database was checked before applying: EstimateVersion and EstimateItem
  held no rows. Their drop below is therefore data-loss free; a database that does hold
  rows must be exported first (see docs/operations/migrations.md).

  Warnings from the generation:

  - You are about to drop the `EstimateItem` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `EstimateVersion` table. If the table is not empty, all the data it contains will be lost.

*/
-- CreateEnum
CREATE TYPE "QuoteSaleType" AS ENUM ('GOODS_DELIVERY', 'SERVICE_PROVISION');

-- CreateEnum
CREATE TYPE "QuoteStatus" AS ENUM ('BROUILLON', 'ENVOYE', 'ACCEPTE', 'REFUSE', 'EXPIRE');

-- CreateEnum
CREATE TYPE "QuoteUnit" AS ENUM ('UNIT', 'KG', 'G', 'HOUR', 'DAY', 'MONTH', 'FLAT_RATE', 'METER', 'SQUARE_METER', 'LITER', 'CUSTOM');

-- CreateEnum
CREATE TYPE "QuoteDiscountKind" AS ENUM ('NONE', 'PERCENT', 'AMOUNT');

-- DropForeignKey
ALTER TABLE "EstimateItem" DROP CONSTRAINT "EstimateItem_versionId_fkey";

-- DropForeignKey
ALTER TABLE "EstimateVersion" DROP CONSTRAINT "EstimateVersion_projectId_fkey";

-- DropForeignKey
ALTER TABLE "EstimateVersion" DROP CONSTRAINT "EstimateVersion_workspaceId_fkey";

-- AlterTable
ALTER TABLE "Client" ADD COLUMN     "addressLine1" TEXT,
ADD COLUMN     "addressLine2" TEXT,
ADD COLUMN     "city" TEXT,
ADD COLUMN     "country" TEXT NOT NULL DEFAULT 'France',
ADD COLUMN     "legalId" TEXT,
ADD COLUMN     "postalCode" TEXT,
ADD COLUMN     "vatNumber" TEXT;

-- DropTable
DROP TABLE "EstimateItem";

-- DropTable
DROP TABLE "EstimateVersion";

-- DropEnum
DROP TYPE "EstimateVersionKind";

-- DropEnum
DROP TYPE "EstimateVersionStatus";

-- CreateTable
CREATE TABLE "SellerSetting" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "legalForm" TEXT,
    "shareCapital" DECIMAL(18,2),
    "siren" TEXT,
    "vatNumber" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "addressLine1" TEXT,
    "addressLine2" TEXT,
    "postalCode" TEXT,
    "city" TEXT,
    "country" TEXT NOT NULL DEFAULT 'France',
    "logoDataUrl" TEXT,
    "bankName" TEXT,
    "iban" TEXT,
    "bic" TEXT,
    "defaultSpecialMention" TEXT,
    "defaultLatePenalties" TEXT,
    "defaultRecoveryFee" DECIMAL(18,2) NOT NULL DEFAULT 40,
    "defaultDiscountText" TEXT,
    "numberPrefix" TEXT NOT NULL DEFAULT 'D',
    "numberPattern" TEXT NOT NULL DEFAULT '{PREFIX}-{YYYY}-{SEQ:4}',
    "counter" INTEGER NOT NULL DEFAULT 0,
    "counterYear" INTEGER,
    "resetYearly" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SellerSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Quote" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "issueDate" DATE NOT NULL,
    "expiryDate" DATE NOT NULL,
    "saleType" "QuoteSaleType" NOT NULL,
    "status" "QuoteStatus" NOT NULL DEFAULT 'BROUILLON',
    "currency" CHAR(3) NOT NULL DEFAULT 'EUR',
    "sellerSnapshot" JSONB NOT NULL,
    "clientSnapshot" JSONB NOT NULL,
    "specialMention" TEXT,
    "latePenalties" TEXT,
    "recoveryFee" DECIMAL(18,2) NOT NULL DEFAULT 40,
    "discountText" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Quote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuoteLine" (
    "id" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "quantity" DECIMAL(18,3) NOT NULL,
    "unit" "QuoteUnit" NOT NULL DEFAULT 'UNIT',
    "customUnit" TEXT,
    "unitPriceHT" DECIMAL(18,2) NOT NULL,
    "vatRate" DECIMAL(4,1) NOT NULL,
    "discountKind" "QuoteDiscountKind" NOT NULL DEFAULT 'NONE',
    "discountValue" DECIMAL(18,2) NOT NULL DEFAULT 0,

    CONSTRAINT "QuoteLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SellerSetting_workspaceId_key" ON "SellerSetting"("workspaceId");

-- CreateIndex
CREATE INDEX "Quote_workspaceId_status_issueDate_idx" ON "Quote"("workspaceId", "status", "issueDate");

-- CreateIndex
CREATE INDEX "Quote_workspaceId_clientId_idx" ON "Quote"("workspaceId", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "Quote_workspaceId_number_key" ON "Quote"("workspaceId", "number");

-- CreateIndex
CREATE INDEX "QuoteLine_quoteId_idx" ON "QuoteLine"("quoteId");

-- CreateIndex
CREATE UNIQUE INDEX "QuoteLine_quoteId_position_key" ON "QuoteLine"("quoteId", "position");

-- AddForeignKey
ALTER TABLE "SellerSetting" ADD CONSTRAINT "SellerSetting_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuoteLine" ADD CONSTRAINT "QuoteLine_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
