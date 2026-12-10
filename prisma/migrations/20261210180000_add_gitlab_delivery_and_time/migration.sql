-- M14-03: GitLab delivery history and raw timelog snapshots.
--
-- Additive table plus two nullable columns. No row is rewritten.
-- * PullRequestSnapshot.additions/deletions/changedFiles become nullable: GitLab does
--   not expose line or file counts without reading diffs, which the authorised scope
--   excludes. NULL means unknown, never zero.
-- * TimeEntrySnapshot stores GitLab timelogs for M14-06 to map. The provider timelog id
--   is the dedupe key; no summary or other free text is stored.
-- Rollback: drop "TimeEntrySnapshot". Before restoring NOT NULL on the line counts,
-- replace NULL with 0 (the original behaviour) or delete the affected GitLab rows.

-- AlterTable
ALTER TABLE "PullRequestSnapshot" ALTER COLUMN "additions" DROP NOT NULL,
ALTER COLUMN "deletions" DROP NOT NULL,
ALTER COLUMN "changedFiles" DROP NOT NULL;

-- CreateTable
CREATE TABLE "TimeEntrySnapshot" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "externalId" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "mergeRequestNumber" INTEGER,
    "userExternalId" TEXT NOT NULL,
    "spentAt" DATE NOT NULL,
    "seconds" INTEGER NOT NULL,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TimeEntrySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TimeEntrySnapshot_connectionId_repository_spentAt_idx" ON "TimeEntrySnapshot"("connectionId", "repository", "spentAt");

-- CreateIndex
CREATE UNIQUE INDEX "TimeEntrySnapshot_connectionId_externalId_key" ON "TimeEntrySnapshot"("connectionId", "externalId");

-- AddForeignKey
ALTER TABLE "TimeEntrySnapshot" ADD CONSTRAINT "TimeEntrySnapshot_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
