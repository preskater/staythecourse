-- M15-06: margin-risk alert kinds for the profitability and agents modules.
--
-- Additive only: four enum values. No existing row is read, rewritten or deleted.
-- PostgreSQL cannot drop enum values; a rollback leaves them unused and harmless.
ALTER TYPE "AlertKind" ADD VALUE 'PROJECT_BUDGET_OVERRUN';
ALTER TYPE "AlertKind" ADD VALUE 'PROJECT_MARGIN_EROSION';
ALTER TYPE "AlertKind" ADD VALUE 'GROWING_REWORK';
ALTER TYPE "AlertKind" ADD VALUE 'AI_COST_ACCEPTANCE_DROP';
