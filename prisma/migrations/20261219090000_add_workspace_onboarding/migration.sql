-- M19-01: guided modular onboarding state.
--
-- Additive only: two enums and two tables tied to "Workspace" with cascade delete. No
-- existing row is read, rewritten or deleted; existing workspaces start with no
-- onboarding row, so the wizard shows them as "not started".
-- Rollback: drop the two tables, then the two enums. No workspace data depends on them.

CREATE TYPE "OnboardingStep" AS ENUM ('WORKSPACE_TYPE', 'MODULES', 'PRIVACY', 'SOURCES', 'PROJECT_MAPPING');
CREATE TYPE "OnboardingStepStatus" AS ENUM ('DONE', 'SKIPPED');

CREATE TABLE "WorkspaceOnboarding" (
    "workspaceId" TEXT NOT NULL,
    "privacyAcknowledgedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WorkspaceOnboarding_pkey" PRIMARY KEY ("workspaceId")
);

CREATE TABLE "OnboardingStepRecord" (
    "workspaceId" TEXT NOT NULL,
    "step" "OnboardingStep" NOT NULL,
    "status" "OnboardingStepStatus" NOT NULL,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OnboardingStepRecord_pkey" PRIMARY KEY ("workspaceId","step")
);

ALTER TABLE "WorkspaceOnboarding" ADD CONSTRAINT "WorkspaceOnboarding_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OnboardingStepRecord" ADD CONSTRAINT "OnboardingStepRecord_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "WorkspaceOnboarding"("workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
