-- M13-06: per-agent guardrail policy and recorded exceptions.
--
-- Additive only: one enum and two tables. No existing row is read or rewritten.
-- The spend ceiling is not stored here: it is an AiBudget row with dimension = 'agent'
-- (M12-03), so spend and alerts keep a single source of truth.
-- Semantics: allowed models are declarative (no gateway executes agents); an override
-- records an exception with actor, reason and optional period, and never silences an
-- alert. Both tables are workspace-scoped and cascade with their agent.
-- Rollback: drop "AgentPolicyOverride", "AgentPolicy", then the enum.

-- CreateEnum
CREATE TYPE "AgentPolicyOverrideKind" AS ENUM ('CEILING', 'MODEL');

-- CreateTable
CREATE TABLE "AgentPolicy" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "allowedModels" JSONB NOT NULL DEFAULT '[]',
    "thresholdPercent" DECIMAL(6,2),
    "overrunMarginPercent" DECIMAL(6,2),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AgentPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentPolicyOverride" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "kind" "AgentPolicyOverrideKind" NOT NULL,
    "reason" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "periodStart" DATE,
    "periodEnd" DATE,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentPolicyOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentPolicy_agentId_key" ON "AgentPolicy"("agentId");

-- CreateIndex
CREATE INDEX "AgentPolicy_workspaceId_idx" ON "AgentPolicy"("workspaceId");

-- CreateIndex
CREATE INDEX "AgentPolicyOverride_workspaceId_agentId_createdAt_idx" ON "AgentPolicyOverride"("workspaceId", "agentId", "createdAt");

-- AddForeignKey
ALTER TABLE "AgentPolicy" ADD CONSTRAINT "AgentPolicy_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentPolicy" ADD CONSTRAINT "AgentPolicy_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentPolicyOverride" ADD CONSTRAINT "AgentPolicyOverride_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentPolicyOverride" ADD CONSTRAINT "AgentPolicyOverride_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The period is open-ended (both NULL) or a complete ordered range.
ALTER TABLE "AgentPolicyOverride" ADD CONSTRAINT "AgentPolicyOverride_period_check" CHECK (
    ("periodStart" IS NULL AND "periodEnd" IS NULL)
    OR ("periodStart" IS NOT NULL AND "periodEnd" IS NOT NULL AND "periodEnd" >= "periodStart")
);
