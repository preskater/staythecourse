-- M17-05: additive draft records created when a commercial intervention is accepted.
--
-- Nothing is ever sent: a draft is a client-facing text generated server-side from the
-- recommendation, kept for manual review. One draft per accepted recommendation
-- (`recommendationId` unique); project/client are optional snapshots so a client-level
-- rate review stays readable if a record is later removed.
CREATE TYPE "InterventionDraftKind" AS ENUM ('CHANGE_REQUEST', 'NOTE');

CREATE TABLE "InterventionDraft" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "recommendationId" TEXT NOT NULL,
    "projectId" TEXT,
    "clientId" TEXT,
    "currency" CHAR(3),
    "kind" "InterventionDraftKind" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InterventionDraft_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InterventionDraft_recommendationId_key"
    ON "InterventionDraft"("recommendationId");
CREATE INDEX "InterventionDraft_workspaceId_createdAt_idx"
    ON "InterventionDraft"("workspaceId", "createdAt");

ALTER TABLE "InterventionDraft" ADD CONSTRAINT "InterventionDraft_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InterventionDraft" ADD CONSTRAINT "InterventionDraft_recommendationId_fkey" FOREIGN KEY ("recommendationId") REFERENCES "Recommendation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InterventionDraft" ADD CONSTRAINT "InterventionDraft_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InterventionDraft" ADD CONSTRAINT "InterventionDraft_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InterventionDraft" ADD CONSTRAINT "InterventionDraft_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
