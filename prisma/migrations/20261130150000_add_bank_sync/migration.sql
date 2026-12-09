-- AlterTable
ALTER TABLE "BankConnection" ADD COLUMN     "lastRunCounters" JSONB,
ADD COLUMN     "syncStartedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "BankIgnoredTransaction" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "externalRef" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankIgnoredTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BankIgnoredTransaction_workspaceId_createdAt_idx" ON "BankIgnoredTransaction"("workspaceId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BankIgnoredTransaction_workspaceId_externalRef_key" ON "BankIgnoredTransaction"("workspaceId", "externalRef");

-- AddForeignKey
ALTER TABLE "BankIgnoredTransaction" ADD CONSTRAINT "BankIgnoredTransaction_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
