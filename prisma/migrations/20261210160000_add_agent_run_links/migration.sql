-- M13-04: typed links from agent runs to pull/merge requests and quality signals.
--
-- Additive only: one enum and two tables. No existing row is read or rewritten.
-- Semantics: a link is an association, never a causality claim.
-- Deletion policy:
--   * AgentRunPullRequest follows both entities (ON DELETE CASCADE): when delivery
--     retention prunes a pull request (M14-02), the link goes with it. The raw URL
--     remains in AgentRun.deliveryLinks, which this migration does not touch.
--   * AgentRunSignal has no target table: revert, defect and rollback URLs persist
--     with the run, because no stored entity exists (or survives) to cascade to.
-- Rollback: drop "AgentRunSignal", "AgentRunPullRequest", then the enum.

-- CreateEnum
CREATE TYPE "AgentRunSignalKind" AS ENUM ('REVERT', 'DEFECT', 'ROLLBACK');

-- CreateTable
CREATE TABLE "AgentRunPullRequest" (
    "runId" TEXT NOT NULL,
    "pullRequestId" TEXT NOT NULL,

    CONSTRAINT "AgentRunPullRequest_pkey" PRIMARY KEY ("runId","pullRequestId")
);

-- CreateTable
CREATE TABLE "AgentRunSignal" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "kind" "AgentRunSignalKind" NOT NULL,
    "url" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentRunSignal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentRunPullRequest_pullRequestId_idx" ON "AgentRunPullRequest"("pullRequestId");

-- CreateIndex
CREATE INDEX "AgentRunSignal_runId_idx" ON "AgentRunSignal"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRunSignal_runId_kind_url_key" ON "AgentRunSignal"("runId", "kind", "url");

-- AddForeignKey
ALTER TABLE "AgentRunPullRequest" ADD CONSTRAINT "AgentRunPullRequest_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRunPullRequest" ADD CONSTRAINT "AgentRunPullRequest_pullRequestId_fkey" FOREIGN KEY ("pullRequestId") REFERENCES "PullRequestSnapshot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRunSignal" ADD CONSTRAINT "AgentRunSignal_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
