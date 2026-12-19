-- M19-07: commercial entitlement hook.
--
-- Additive only: one table tied to "Workspace" with cascade delete. No existing row is
-- read, rewritten or deleted; a workspace without a row uses the permissive default
-- plan, so existing workspaces keep every module and unlimited seats.
-- Rollback: drop the table. Technical module activation is untouched.

CREATE TABLE "WorkspaceEntitlement" (
    "workspaceId" TEXT NOT NULL,
    "planKey" TEXT NOT NULL DEFAULT 'default',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WorkspaceEntitlement_pkey" PRIMARY KEY ("workspaceId")
);

CREATE INDEX "WorkspaceEntitlement_planKey_idx" ON "WorkspaceEntitlement"("planKey");

ALTER TABLE "WorkspaceEntitlement" ADD CONSTRAINT "WorkspaceEntitlement_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
