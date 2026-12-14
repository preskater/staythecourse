-- M12-06: deterministic cost waste detectors.
--
-- Additive only: six alert kinds. No existing row is read, rewritten or deleted.
-- PostgreSQL cannot drop enum values, so a rollback leaves the unused values in place:
-- they are harmless because no rule emits them once the code is reverted.
ALTER TYPE "AlertKind" ADD VALUE 'UNUSUAL_BURN';
ALTER TYPE "AlertKind" ADD VALUE 'IDLE_SEATS';
ALTER TYPE "AlertKind" ADD VALUE 'DUPLICATED_TOOLS';
ALTER TYPE "AlertKind" ADD VALUE 'RUNAWAY_KEY';
ALTER TYPE "AlertKind" ADD VALUE 'EXPENSIVE_FALLBACK';
ALTER TYPE "AlertKind" ADD VALUE 'EXPIRING_CREDITS';
