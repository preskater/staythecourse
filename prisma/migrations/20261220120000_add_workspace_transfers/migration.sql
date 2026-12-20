-- M10-06: typed transfers between a company workspace and a personal or family workspace.
--
-- Additive only: one enum, one table, one index. No existing row is read, rewritten
-- or deleted. Rollback drops the table, the enum and the index.
CREATE TYPE "WorkspaceTransferFlow" AS ENUM ('COMPENSATION', 'CONTRIBUTION', 'REIMBURSEMENT', 'WITHDRAWAL');

CREATE TABLE "WorkspaceTransfer" (
    "id" TEXT NOT NULL,
    "flow" "WorkspaceTransferFlow" NOT NULL,
    "fromWorkspaceId" TEXT NOT NULL,
    "toWorkspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceTransfer_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Transaction_transferGroupId_idx" ON "Transaction"("transferGroupId");
CREATE INDEX "WorkspaceTransfer_fromWorkspaceId_idx" ON "WorkspaceTransfer"("fromWorkspaceId");
CREATE INDEX "WorkspaceTransfer_toWorkspaceId_idx" ON "WorkspaceTransfer"("toWorkspaceId");

ALTER TABLE "WorkspaceTransfer" ADD CONSTRAINT "WorkspaceTransfer_fromWorkspaceId_fkey" FOREIGN KEY ("fromWorkspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkspaceTransfer" ADD CONSTRAINT "WorkspaceTransfer_toWorkspaceId_fkey" FOREIGN KEY ("toWorkspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WorkspaceTransfer" ADD CONSTRAINT "WorkspaceTransfer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
