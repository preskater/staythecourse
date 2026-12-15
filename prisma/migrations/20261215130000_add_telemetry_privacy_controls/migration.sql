-- M18-03: developer telemetry privacy controls.
--
-- Additive only: three consent flags default to false (off) and one isolated table
-- stores captured prompt/completion content. Metadata-only ingestion is unchanged;
-- retention policies stay in M18-06.
-- Rollback: drop "AgentRunContent", then the three boolean columns.

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN "contentCaptureConsent" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "IntegrationConnection" ADD COLUMN "contentCaptureConsent" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "AiProviderConnection" ADD COLUMN "contentCaptureConsent" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "AgentRunContent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "prompt" TEXT,
    "completion" TEXT,
    "capturedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AgentRunContent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentRunContent_runId_key" ON "AgentRunContent"("runId");

-- CreateIndex
CREATE INDEX "AgentRunContent_workspaceId_capturedAt_idx" ON "AgentRunContent"("workspaceId", "capturedAt");

-- AddForeignKey
ALTER TABLE "AgentRunContent" ADD CONSTRAINT "AgentRunContent_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRunContent" ADD CONSTRAINT "AgentRunContent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
