import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * M21-01 migration invariants.
 *
 * The suite runs without a database, so the migration itself is the contract: the
 * loan registry is additive, missing terms are nullable (unknown, never zero) and
 * the rollback drops only what this migration created.
 */
const SQL = readFileSync(
  join(process.cwd(), "prisma/migrations/20261118160000_add_loans/migration.sql"),
  "utf8",
);

describe("invariant: loan registry migration", () => {
  it("creates the two enums and the workspace-scoped Loan table", () => {
    expect(SQL).toContain('CREATE TYPE "LoanPurpose"');
    expect(SQL).toContain('CREATE TYPE "LoanInsuranceMode"');
    expect(SQL).toContain('CREATE TABLE "Loan"');
    expect(SQL).toContain('CREATE INDEX "Loan_workspaceId_idx" ON "Loan"("workspaceId");');
    expect(SQL).toContain(
      'CREATE INDEX "Loan_workspaceId_archivedAt_idx" ON "Loan"("workspaceId", "archivedAt");',
    );
    expect(SQL).toContain(
      'ALTER TABLE "Loan" ADD CONSTRAINT "Loan_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;',
    );
  });

  it("keeps missing terms nullable instead of defaulting them to zero", () => {
    const lines = SQL.split("\n");
    for (const column of [
      "annualRate",
      "termMonths",
      "firstDueDate",
      "insuranceMode",
      "fees",
      "outstandingBalance",
    ]) {
      const definition = lines.find((line) => line.trim().startsWith(`"${column}" `));
      expect(definition, `${column} definition`).toBeDefined();
      expect(definition).not.toContain("NOT NULL");
      expect(definition).not.toContain("DEFAULT");
    }
  });

  it("is additive: no existing table is altered and the rollback drops only new objects", () => {
    const executable = SQL.split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/ALTER TABLE "(PropertyLoan|Transaction|Property|Workspace)"/);
    expect(executable).not.toMatch(/DROP TABLE|DELETE FROM|INSERT INTO|UPDATE "/);
    expect(SQL).toContain('DROP TABLE "Loan";');
    expect(SQL).toContain('DROP TYPE "LoanInsuranceMode";');
    expect(SQL).toContain('DROP TYPE "LoanPurpose";');
  });
});
