-- M14-05: GitLab compute usage, generic runner classes and provider quotas.
--
-- Additive except for the deliberate CiMinuteRate rename: `os` becomes `runnerClass`
-- (OS code for GitHub, configured runner description for GitLab). The rename keeps
-- existing rates; they become SHARED with factor 1, so a Windows/macOS factor must be
-- configured explicitly from now on.
-- New: CiRunnerKind, CiUsageSnapshot (provider-reported namespace minutes), and
-- runnerClass/runnerKind on CiJobSnapshot. No job content, logs or artifacts.
-- Rollback: drop "CiUsageSnapshot", the two CiJobSnapshot columns, the new CiMinuteRate
-- columns and indexes, recreate the old `os` index, then the enum.

-- CreateEnum
CREATE TYPE "CiRunnerKind" AS ENUM ('SHARED', 'SELF_HOSTED');

-- CreateEnum
CREATE TYPE "CiUsageState" AS ENUM ('OK', 'NOT_AUTHORISED', 'ERROR');

-- DropIndex
DROP INDEX "CiMinuteRate_connectionId_os_effectiveFrom_idx";

-- DropIndex
DROP INDEX "CiMinuteRate_connectionId_os_effectiveFrom_key";

-- RenameColumn
ALTER TABLE "CiMinuteRate" RENAME COLUMN "os" TO "runnerClass";

-- AlterTable
ALTER TABLE "CiMinuteRate" ADD COLUMN     "factor" DECIMAL(6,2) NOT NULL DEFAULT 1,
ADD COLUMN     "kind" "CiRunnerKind" NOT NULL DEFAULT 'SHARED';

-- AlterTable
ALTER TABLE "CiJobSnapshot" ADD COLUMN     "runnerClass" TEXT,
ADD COLUMN     "runnerKind" "CiRunnerKind";

-- CreateTable
CREATE TABLE "CiUsageSnapshot" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'NAMESPACE',
    "state" "CiUsageState" NOT NULL DEFAULT 'OK',
    "minutesUsed" DECIMAL(18,2),
    "purchasedMinutes" DECIMAL(18,2),
    "currency" CHAR(3) NOT NULL DEFAULT 'USD',
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CiUsageSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CiUsageSnapshot_connectionId_periodStart_idx" ON "CiUsageSnapshot"("connectionId", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX "CiUsageSnapshot_connectionId_periodStart_periodEnd_scope_key" ON "CiUsageSnapshot"("connectionId", "periodStart", "periodEnd", "scope");

-- CreateIndex
CREATE INDEX "CiMinuteRate_connectionId_runnerClass_kind_effectiveFrom_idx" ON "CiMinuteRate"("connectionId", "runnerClass", "kind", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "CiMinuteRate_connectionId_runnerClass_kind_effectiveFrom_key" ON "CiMinuteRate"("connectionId", "runnerClass", "kind", "effectiveFrom");

-- AddForeignKey
ALTER TABLE "CiUsageSnapshot" ADD CONSTRAINT "CiUsageSnapshot_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
