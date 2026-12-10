-- M14-06: canonical time entries and explicit person mappings.
--
-- Additive: two tables. Raw GitLab timelogs stay in TimeEntrySnapshot; this is the
-- provider-neutral mapping future adapters write. Durations are whole minutes
-- (rounded up from the source), never floats. A missing person or project mapping is
-- NULL and stays visibly unknown/unallocated.
-- Rollback: drop "TimePersonMapping", then "TimeEntry".

-- CreateTable
CREATE TABLE "TimeEntry" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "externalId" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "mergeRequestNumber" INTEGER,
    "personExternalId" TEXT NOT NULL,
    "personUserId" TEXT,
    "projectId" TEXT,
    "spentOn" DATE NOT NULL,
    "durationMinutes" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TimeEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TimePersonMapping" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "provider" "IntegrationProvider" NOT NULL,
    "externalUserId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TimePersonMapping_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TimeEntry_workspaceId_spentOn_idx" ON "TimeEntry"("workspaceId", "spentOn");

-- CreateIndex
CREATE INDEX "TimeEntry_workspaceId_projectId_idx" ON "TimeEntry"("workspaceId", "projectId");

-- CreateIndex
CREATE UNIQUE INDEX "TimeEntry_connectionId_externalId_key" ON "TimeEntry"("connectionId", "externalId");

-- CreateIndex
CREATE INDEX "TimePersonMapping_workspaceId_userId_idx" ON "TimePersonMapping"("workspaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "TimePersonMapping_workspaceId_provider_externalUserId_key" ON "TimePersonMapping"("workspaceId", "provider", "externalUserId");

-- AddForeignKey
ALTER TABLE "TimeEntry" ADD CONSTRAINT "TimeEntry_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimeEntry" ADD CONSTRAINT "TimeEntry_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "IntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimePersonMapping" ADD CONSTRAINT "TimePersonMapping_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimePersonMapping" ADD CONSTRAINT "TimePersonMapping_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
