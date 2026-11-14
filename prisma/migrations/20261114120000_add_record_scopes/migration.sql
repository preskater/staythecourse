-- M8-02: shared, private and read-only scopes.
--
-- Additive. Every new and existing row is PRIVATE: a record is shared deliberately,
-- never by accident. The creator (`userId`) owns the scope; the existing column becomes
-- security-relevant, so null creators are paired with the workspace's oldest owner.
-- Rows created since M7-04 did not set `userId`, hence the backfill.
--
-- Alerts are per member from now on: an episode is computed from what one member may
-- see, and is never shown to another. Their existing rows belong to the workspace owner.

-- 1. The scope vocabulary.
CREATE TYPE "RecordScope" AS ENUM ('PRIVATE', 'SHARED', 'READ_ONLY');

-- 2. One column per scoped record. The database default keeps a bypassing writer private.
ALTER TABLE "Account" ADD COLUMN "scope" "RecordScope" NOT NULL DEFAULT 'PRIVATE';
ALTER TABLE "Transaction" ADD COLUMN "scope" "RecordScope" NOT NULL DEFAULT 'PRIVATE';
ALTER TABLE "Budget" ADD COLUMN "scope" "RecordScope" NOT NULL DEFAULT 'PRIVATE';
ALTER TABLE "Goal" ADD COLUMN "scope" "RecordScope" NOT NULL DEFAULT 'PRIVATE';

-- 3. Pair every creatorless row with the workspace's oldest owner. A private row without
-- an owner would be invisible to everyone, including the person who entered it.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['Account', 'Transaction', 'Budget', 'Goal', 'Alert'] LOOP
    EXECUTE format(
      'UPDATE %I r SET "userId" = (
         SELECT m."userId" FROM "WorkspaceMember" m
         WHERE m."workspaceId" = r."workspaceId" AND m.role = ''OWNER''
         ORDER BY m."createdAt" ASC
         LIMIT 1
       )
       WHERE r."userId" IS NULL',
      t
    );
  END LOOP;
END $$;

-- 4. Names and budget periods are unique per creator, not per workspace: two members may
-- each hold a private account called "Courant" without colliding on a row they cannot
-- see (a collision message would reveal that the row exists).
DROP INDEX "Account_workspaceId_name_key";
CREATE UNIQUE INDEX "Account_workspaceId_userId_name_key"
  ON "Account"("workspaceId", "userId", "name");

DROP INDEX "Budget_workspaceId_categoryId_year_month_currency_key";
CREATE UNIQUE INDEX "Budget_workspaceId_userId_categoryId_year_month_currency_key"
  ON "Budget"("workspaceId", "userId", "categoryId", "year", "month", "currency");

-- 5. Alert episodes are per member.
DROP INDEX "Alert_workspaceId_fingerprint_key";
CREATE UNIQUE INDEX "Alert_workspaceId_userId_fingerprint_key"
  ON "Alert"("workspaceId", "userId", "fingerprint");

DROP INDEX "Alert_workspaceId_status_idx";
CREATE INDEX "Alert_workspaceId_userId_status_idx"
  ON "Alert"("workspaceId", "userId", "status");
