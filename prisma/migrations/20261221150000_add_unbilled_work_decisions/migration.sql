-- M15-05: unbilled completed work — additive decision records.
--
-- Additive only: one enum and one table. No existing row is read or rewritten.
-- Rollback: drop "UnbilledWorkDecision", then the enum "UnbilledWorkAction".

-- CreateEnum
CREATE TYPE "UnbilledWorkAction" AS ENUM ('LINK_INVOICE', 'DISMISS', 'DRAFT_BILLING');

-- CreateTable
CREATE TABLE "UnbilledWorkDecision" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "periodMonth" CHAR(7) NOT NULL,
    "action" "UnbilledWorkAction" NOT NULL,
    "invoiceId" TEXT,
    "reason" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnbilledWorkDecision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UnbilledWorkDecision_workspaceId_projectId_periodMonth_idx" ON "UnbilledWorkDecision"("workspaceId", "projectId", "periodMonth");

-- CreateIndex
CREATE INDEX "UnbilledWorkDecision_workspaceId_createdAt_idx" ON "UnbilledWorkDecision"("workspaceId", "createdAt");

-- AddForeignKey
ALTER TABLE "UnbilledWorkDecision" ADD CONSTRAINT "UnbilledWorkDecision_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnbilledWorkDecision" ADD CONSTRAINT "UnbilledWorkDecision_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnbilledWorkDecision" ADD CONSTRAINT "UnbilledWorkDecision_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "RevenueDocument"("id") ON DELETE SET NULL ON UPDATE CASCADE;
