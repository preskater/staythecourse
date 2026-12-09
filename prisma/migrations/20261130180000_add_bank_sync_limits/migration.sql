-- AlterTable
ALTER TABLE "BankConnection" ADD COLUMN     "lastAttemptAt" TIMESTAMPTZ(3),
ADD COLUMN     "syncAttemptDate" DATE,
ADD COLUMN     "syncAttemptsCount" INTEGER NOT NULL DEFAULT 0;
