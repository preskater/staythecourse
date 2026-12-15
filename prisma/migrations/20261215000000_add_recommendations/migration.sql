-- M17-01: generic recommendation framework.
--
-- Open recommendations stay deterministic and are recomputed on read; this table keeps
-- one decision per proposal identity (kind + subject + period + formula version). The
-- existing M8-05 budget decisions are copied into it before the budget-specific table
-- is dropped, with the fields each lifecycle action needs preserved:
--   * APPLIED becomes ACCEPTED, DISMISSED stays DISMISSED;
--   * proposedAction rebuilds the envelope to apply and its display metadata;
--   * previousState snapshot lets undo restore the old amount or delete the created row;
--   * confidence follows the same sample-month rule as the generator (M17-01).
CREATE TYPE "RecommendationStatus" AS ENUM ('ACCEPTED', 'DISMISSED', 'SNOOZED', 'UNDONE');
CREATE TYPE "RecommendationConfidence" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

CREATE TABLE "Recommendation" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT,
    "kind" TEXT NOT NULL,
    "subjectKey" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "formulaVersion" INTEGER NOT NULL,
    "confidence" "RecommendationConfidence" NOT NULL,
    "evidence" JSONB NOT NULL,
    "proposedAction" JSONB NOT NULL,
    "previousState" JSONB,
    "status" "RecommendationStatus" NOT NULL,
    "snoozedUntil" TIMESTAMPTZ(3),
    "decidedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMPTZ(3),
    "outcomeCode" TEXT,
    "outcomeEvidence" JSONB,
    "outcomeRecordedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Recommendation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Recommendation_decision_key"
    ON "Recommendation"("workspaceId", "kind", "subjectKey", "periodKey", "formulaVersion");
CREATE INDEX "Recommendation_period_idx"
    ON "Recommendation"("workspaceId", "kind", "periodKey", "status");

ALTER TABLE "Recommendation" ADD CONSTRAINT "Recommendation_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Recommendation" ADD CONSTRAINT "Recommendation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

INSERT INTO "Recommendation" (
    "id",
    "workspaceId",
    "userId",
    "kind",
    "subjectKey",
    "periodKey",
    "formulaVersion",
    "confidence",
    "evidence",
    "proposedAction",
    "previousState",
    "status",
    "snoozedUntil",
    "decidedAt",
    "undoneAt",
    "outcomeCode",
    "outcomeEvidence",
    "outcomeRecordedAt"
)
SELECT
    br."id",
    br."workspaceId",
    br."userId",
    'BUDGET_ENVELOPE',
    br."categoryId" || '|' || br."currency",
    br."targetYear"::text || '-' || lpad(br."targetMonth"::text, 2, '0'),
    br."formulaVersion",
    (CASE
        WHEN COALESCE(jsonb_array_length(br."evidence"->'sampleMonths'), 0) <= 3 THEN 'LOW'
        WHEN COALESCE(jsonb_array_length(br."evidence"->'sampleMonths'), 0) <= 5 THEN 'MEDIUM'
        ELSE 'HIGH'
    END)::"RecommendationConfidence",
    br."evidence",
    jsonb_build_object(
        'type', 'BUDGET_ENVELOPE',
        'categoryId', br."categoryId",
        'categoryName', c."name",
        'categoryKind', c."kind"::text,
        'currency', br."currency"::text,
        'year', br."targetYear",
        'month', br."targetMonth",
        'amount', br."proposedAmount"::text
    ),
    CASE
        WHEN br."status" = 'APPLIED' AND br."previousAmount" IS NULL AND br."budgetId" IS NOT NULL
            THEN jsonb_build_object('createdBudgetId', br."budgetId")
        WHEN br."status" = 'APPLIED' AND br."budgetId" IS NOT NULL
            THEN jsonb_build_object(
                'budgetId', br."budgetId",
                'previousAmount', br."previousAmount"::text
            )
        ELSE NULL
    END,
    (CASE br."status" WHEN 'APPLIED' THEN 'ACCEPTED' ELSE 'DISMISSED' END)::"RecommendationStatus",
    NULL,
    br."decidedAt",
    NULL,
    NULL,
    NULL,
    NULL
FROM "BudgetRecommendation" br
JOIN "Category" c ON c."id" = br."categoryId";

DROP TABLE "BudgetRecommendation";
DROP TYPE "BudgetRecommendationStatus";
