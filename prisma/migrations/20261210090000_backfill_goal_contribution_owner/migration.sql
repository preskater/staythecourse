-- M8-02 follow-up: attribute goal contributions to their creator.
--
-- The scope migration paired creatorless rows with the workspace's oldest owner for the
-- four scoped tables and the alerts, but `GoalContribution` carries an author column of
-- its own (its scope follows its goal's) and was missed. New contributions set their
-- author in the application; this backfills the rows already written, so the household
-- overview can attribute each logged amount to the member who made it.
UPDATE "GoalContribution" c
SET "userId" = (
  SELECT m."userId" FROM "WorkspaceMember" m
  WHERE m."workspaceId" = c."workspaceId" AND m.role = 'OWNER'
  ORDER BY m."createdAt" ASC
  LIMIT 1
)
WHERE c."userId" IS NULL;
