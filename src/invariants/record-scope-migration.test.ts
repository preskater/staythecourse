import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * M8-02 migration invariants.
 *
 * The suite runs without a database, so the migration itself is the contract: every
 * scoped table must gain a column that defaults to PRIVATE, creatorless rows must be
 * paired with the workspace's owner (a private row without one is invisible to
 * everyone), and names/periods must stop colliding across members.
 */

const SQL = readFileSync(
  join(
    process.cwd(),
    "prisma/migrations/20261114120000_add_record_scopes/migration.sql",
  ),
  "utf8",
);

/** The follow-up that attributes goal contributions, missed by the first backfill. */
const CONTRIBUTION_SQL = readFileSync(
  join(
    process.cwd(),
    "prisma/migrations/20261210090000_backfill_goal_contribution_owner/migration.sql",
  ),
  "utf8",
);

const SCOPED_TABLES = ["Account", "Transaction", "Budget", "Goal"] as const;

describe("invariant: record scope migration", () => {
  it("adds a scope column that defaults to private on every scoped table", () => {
    for (const table of SCOPED_TABLES) {
      expect(SQL).toContain(
        `ALTER TABLE "${table}" ADD COLUMN "scope" "RecordScope" NOT NULL DEFAULT 'PRIVATE';`,
      );
    }
  });

  it("backfills goal contribution authors, which follow their goal's scope", () => {
    expect(CONTRIBUTION_SQL).toContain('UPDATE "GoalContribution"');
    expect(CONTRIBUTION_SQL).toContain(`m.role = 'OWNER'`);
    expect(CONTRIBUTION_SQL).toContain('ORDER BY m."createdAt" ASC');
    expect(CONTRIBUTION_SQL).toContain('WHERE c."userId" IS NULL');
  });

  it("backfills creatorless rows from the workspace's oldest owner", () => {
    expect(SQL).toContain(
      "FOREACH t IN ARRAY ARRAY['Account', 'Transaction', 'Budget', 'Goal', 'Alert']",
    );
    expect(SQL).toContain(`m.role = ''OWNER''`);
    expect(SQL).toContain("ORDER BY m.\"createdAt\" ASC");
    expect(SQL).toContain(`WHERE r."userId" IS NULL`);
  });

  it("makes an account name unique per creator, not per workspace", () => {
    expect(SQL).toContain(`DROP INDEX "Account_workspaceId_name_key";`);
    expect(SQL).toContain(
      `CREATE UNIQUE INDEX "Account_workspaceId_userId_name_key"
  ON "Account"("workspaceId", "userId", "name");`,
    );
  });

  it("makes a budget period unique per creator, not per workspace", () => {
    expect(SQL).toContain(
      `DROP INDEX "Budget_workspaceId_categoryId_year_month_currency_key";`,
    );
    expect(SQL).toContain(
      `CREATE UNIQUE INDEX "Budget_workspaceId_userId_categoryId_year_month_currency_key"
  ON "Budget"("workspaceId", "userId", "categoryId", "year", "month", "currency");`,
    );
  });

  it("makes alert episodes per member", () => {
    expect(SQL).toContain(
      `CREATE UNIQUE INDEX "Alert_workspaceId_userId_fingerprint_key"
  ON "Alert"("workspaceId", "userId", "fingerprint");`,
    );
  });
});
