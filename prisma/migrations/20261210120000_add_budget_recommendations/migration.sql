-- M8-05: persisted budget recommendation decisions.
--
-- Open recommendations are recomputed deterministically from shared rows on every page
-- load; this table keeps the decision and the evidence it was made on. The unique key
-- makes a decision idempotent and silences the recommendation for its target month and
-- formula version. `evidence` holds shared aggregates only (window, sample months,
-- median, average, min/max, trend, months above the envelope) — never a private row.
CREATE TYPE "BudgetRecommendationStatus" AS ENUM ('APPLIED', 'DISMISSED');

CREATE TABLE "BudgetRecommendation" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT,
    "categoryId" TEXT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "targetYear" INTEGER NOT NULL,
    "targetMonth" INTEGER NOT NULL,
    "formulaVersion" INTEGER NOT NULL,
    "proposedAmount" DECIMAL(18, 2) NOT NULL,
    "previousAmount" DECIMAL(18, 2),
    "status" "BudgetRecommendationStatus" NOT NULL,
    "evidence" JSONB NOT NULL,
    "budgetId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BudgetRecommendation_pkey" PRIMARY KEY ("id")
);

-- One decision per target month and formula version; a new formula version re-opens it.
CREATE UNIQUE INDEX "BudgetRecommendation_decision_key"
    ON "BudgetRecommendation"("workspaceId", "categoryId", "currency", "targetYear", "targetMonth", "formulaVersion");
CREATE INDEX "BudgetRecommendation_period_idx"
    ON "BudgetRecommendation"("workspaceId", "targetYear", "targetMonth", "createdAt");

ALTER TABLE "BudgetRecommendation" ADD CONSTRAINT "BudgetRecommendation_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BudgetRecommendation" ADD CONSTRAINT "BudgetRecommendation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BudgetRecommendation" ADD CONSTRAINT "BudgetRecommendation_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BudgetRecommendation" ADD CONSTRAINT "BudgetRecommendation_budgetId_fkey" FOREIGN KEY ("budgetId") REFERENCES "Budget"("id") ON DELETE SET NULL ON UPDATE CASCADE;
