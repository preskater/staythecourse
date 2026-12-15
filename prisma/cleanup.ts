import "dotenv/config";
import { RETENTION_POLICIES, runRetention } from "../src/jobs/retention";

/**
 * Bounded retention cleanup (M18-06).
 *
 * Run it from a workstation (`npm run db:cleanup`) or from the database tooling
 * image (`docker compose --profile full run --rm migrate npm run db:cleanup`).
 * Nothing schedules it on purpose: a cleanup is an operator decision, like every
 * other deferred job of this repository.
 *
 * Flags:
 * - `--dry-run`: count what would be deleted, delete nothing and write no audit entry;
 * - `--include-financial`: allow the financial-records class when the workspace owner
 *   set a window for it (financial records are never purged by default).
 *
 * The per-class windows come from each workspace's `RetentionPolicy` override or the
 * code defaults documented in `docs/architecture/overview.md`.
 */
function parseFlags(argv: string[]): { dryRun: boolean; includeFinancial: boolean } {
  const known = new Set(["--dry-run", "--include-financial"]);
  for (const arg of argv) {
    if (!known.has(arg)) {
      throw new Error(`Unknown option: ${arg}. Supported: --dry-run, --include-financial.`);
    }
  }
  return {
    dryRun: argv.includes("--dry-run"),
    includeFinancial: argv.includes("--include-financial"),
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const summary = await runRetention(flags);

  console.log(
    `${summary.dryRun ? "[dry-run] " : ""}Retention — ${summary.workspaces.length} workspace(s), ${summary.totalDeleted} row(s)${summary.dryRun ? " would be deleted" : " deleted"}.`,
  );

  for (const definition of RETENTION_POLICIES) {
    console.log(`- ${definition.label}: ${summary.totals[definition.key]}`);
  }

  if (summary.financialSkippedWorkspaces > 0) {
    console.log(
      `Financial records: policy set but skipped for ${summary.financialSkippedWorkspaces} workspace(s); pass --include-financial to apply it.`,
    );
  }
  if (summary.dryRun) {
    console.log("Dry run: no rows were deleted and no audit entry was written.");
  } else if (summary.totalDeleted > 0) {
    console.log("Purge counts recorded as retention.purge in the audit trail.");
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    // Nothing to close explicitly: the Prisma client is released with the process.
  });
