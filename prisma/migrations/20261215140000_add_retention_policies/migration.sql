-- M18-06: per-workspace retention policy overrides.
--
-- Additive only: one table keyed by (workspaceId, dataClass). An absent row uses the
-- code default; a null retentionDays means "never purge" for that class. No existing
-- row is read or rewritten.
-- Rollback: drop "RetentionPolicy".

-- CreateTable
CREATE TABLE "RetentionPolicy" (
    "workspaceId" TEXT NOT NULL,
    "dataClass" TEXT NOT NULL,
    "retentionDays" INTEGER,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RetentionPolicy_pkey" PRIMARY KEY ("workspaceId","dataClass")
);

-- AddForeignKey
ALTER TABLE "RetentionPolicy" ADD CONSTRAINT "RetentionPolicy_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
