-- M14-04: GitHub Actions usage, billing and derived-cost inputs.
--
-- Additive: one enum, four tables and two run columns. No row is rewritten.
-- * CiJobSnapshot keeps raw job duration and runner labels; billable minutes and
--   derived costs are computed from them, never stored as if provider-billed.
-- * ActionsBillingSnapshot keeps org-level provider totals; NOT_AUTHORISED is a row so
--   "no billing permission" is never shown as zero.
-- * ActionsUsageSnapshot stores the optional provider usage report only.
-- * CiMinuteRate supplies the per-OS rate for derived costs; no GitHub price is
--   hardcoded.
-- Rollback: drop "CiMinuteRate", "ActionsUsageSnapshot", "ActionsBillingSnapshot",
-- "CiJobSnapshot", then the enum and the two run columns.

-- CreateEnum
CREATE TYPE "ActionsBillingState" AS ENUM ('OK', 'NOT_AUTHORISED', 'ERROR');

-- AlterTable
ALTER TABLE "CiRunSnapshot" ADD COLUMN     "event" TEXT,
ADD COLUMN     "runAttempt" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "CiJobSnapshot" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "externalId" TEXT NOT NULL,
    "runExternalId" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "conclusion" TEXT,
    "runnerLabels" TEXT[],
    "runAttempt" INTEGER NOT NULL DEFAULT 1,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CiJobSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActionsBillingSnapshot" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "state" "ActionsBillingState" NOT NULL,
    "totalMinutesUsed" DECIMAL(18,2),
    "includedMinutes" DECIMAL(18,2),
    "paidMinutesUsed" DECIMAL(18,2),
    "minutesBreakdown" JSONB,
    "spendingLimitMinutes" DECIMAL(18,2),
    "currency" CHAR(3) NOT NULL DEFAULT 'USD',
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ActionsBillingSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActionsUsageSnapshot" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "repository" TEXT NOT NULL,
    "os" TEXT NOT NULL,
    "minutes" DECIMAL(18,2) NOT NULL,
    "netAmount" DECIMAL(18,2),
    "currency" CHAR(3) NOT NULL DEFAULT 'USD',
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ActionsUsageSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CiMinuteRate" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "os" TEXT NOT NULL,
    "amountPerMinute" DECIMAL(18,6) NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'USD',
    "effectiveFrom" DATE NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CiMinuteRate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CiJobSnapshot_connectionId_repository_startedAt_idx" ON "CiJobSnapshot"("connectionId", "repository", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "CiJobSnapshot_connectionId_externalId_key" ON "CiJobSnapshot"("connectionId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "ActionsBillingSnapshot_connectionId_periodStart_periodEnd_key" ON "ActionsBillingSnapshot"("connectionId", "periodStart", "periodEnd");

-- CreateIndex
CREATE UNIQUE INDEX "ActionsUsageSnapshot_connectionId_periodStart_periodEnd_rep_key" ON "ActionsUsageSnapshot"("connectionId", "periodStart", "periodEnd", "repository", "os");

-- CreateIndex
CREATE INDEX "CiMinuteRate_connectionId_os_effectiveFrom_idx" ON "CiMinuteRate"("connectionId", "os", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "CiMinuteRate_connectionId_os_effectiveFrom_key" ON "CiMinuteRate"("connectionId", "os", "effectiveFrom");

-- AddForeignKey
ALTER TABLE "CiJobSnapshot" ADD CONSTRAINT "CiJobSnapshot_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CiJobSnapshot" ADD CONSTRAINT "CiJobSnapshot_runId_fkey" FOREIGN KEY ("runId") REFERENCES "CiRunSnapshot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ActionsBillingSnapshot" ADD CONSTRAINT "ActionsBillingSnapshot_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ActionsUsageSnapshot" ADD CONSTRAINT "ActionsUsageSnapshot_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CiMinuteRate" ADD CONSTRAINT "CiMinuteRate_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CiMinuteRate" ADD CONSTRAINT "CiMinuteRate_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
