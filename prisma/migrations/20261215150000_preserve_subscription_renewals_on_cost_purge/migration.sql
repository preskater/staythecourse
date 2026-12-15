-- M18-06 fix: a cost entry purged by retention must not erase its subscription renewal
-- marker, otherwise the next `bookDueRenewals` pass books the renewal again.
--
-- `costEntryId` becomes nullable and the foreign key switches from CASCADE to SET NULL:
-- deleting the cost entry keeps the marker with a null link. Existing rows are untouched.
-- Rollback (only while no marker has a null link):
--   DELETE FROM "AiSubscriptionRenewal" WHERE "costEntryId" IS NULL;
--   ALTER TABLE "AiSubscriptionRenewal" ALTER COLUMN "costEntryId" SET NOT NULL;
--   then restore the CASCADE foreign key.

-- DropForeignKey
ALTER TABLE "AiSubscriptionRenewal" DROP CONSTRAINT "AiSubscriptionRenewal_costEntryId_fkey";

-- AlterTable
ALTER TABLE "AiSubscriptionRenewal" ALTER COLUMN "costEntryId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "AiSubscriptionRenewal" ADD CONSTRAINT "AiSubscriptionRenewal_costEntryId_fkey" FOREIGN KEY ("costEntryId") REFERENCES "CostEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;
