-- M18-01: fine-grained per-membership permission overrides.
--
-- Additive only: one enum and one table. An absent row inherits the role preset, so
-- no existing membership is read or rewritten. `permission` is validated text against
-- PERMISSIONS in code (like module keys); the owner never carries an override.
-- Rollback: drop "WorkspaceMemberPermission", then the enum.

-- CreateEnum
CREATE TYPE "PermissionEffect" AS ENUM ('ALLOW', 'DENY');

-- CreateTable
CREATE TABLE "WorkspaceMemberPermission" (
    "memberId" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "effect" "PermissionEffect" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceMemberPermission_pkey" PRIMARY KEY ("memberId","permission")
);

-- AddForeignKey
ALTER TABLE "WorkspaceMemberPermission" ADD CONSTRAINT "WorkspaceMemberPermission_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "WorkspaceMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
