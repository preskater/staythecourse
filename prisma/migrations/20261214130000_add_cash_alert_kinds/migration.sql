-- M16-05: cash planning alert kinds for the micro-business module.
--
-- Additive only: five enum values. No existing row is read, rewritten or deleted.
-- PostgreSQL cannot drop enum values; a rollback leaves them unused and harmless.
ALTER TYPE "AlertKind" ADD VALUE 'OVERDUE_INVOICE';
ALTER TYPE "AlertKind" ADD VALUE 'PAYMENT_DELAY_PATTERN';
ALTER TYPE "AlertKind" ADD VALUE 'CLIENT_CONCENTRATION';
ALTER TYPE "AlertKind" ADD VALUE 'RUNWAY_DETERIORATION';
ALTER TYPE "AlertKind" ADD VALUE 'UPCOMING_OBLIGATION';
