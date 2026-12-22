import "dotenv/config";
import { getPrisma } from "../src/lib/db";
import {
  backfillLegacyPropertyLoans,
  type LegacyBackfillPrisma,
} from "../src/modules/loans/legacy-backfill";

/**
 * Copies the legacy `PropertyLoan` rows into the unified `Loan` registry (M21-06).
 *
 * Run it server-side with the database role, once after the migration that adds the
 * legacy-compatible columns: `npm run db:backfill-loans`. It is re-runnable: the
 * unique `legacyPropertyLoanId` and `skipDuplicates` (ON CONFLICT DO NOTHING) make a
 * second run insert nothing. It never modifies or deletes `PropertyLoan`, which stays
 * the rollback path. Only counts are printed — no amount, label, address or property
 * identifier.
 */
async function main(): Promise<void> {
  const prisma = getPrisma();
  const result = await backfillLegacyPropertyLoans(
    prisma as unknown as LegacyBackfillPrisma,
  );

  console.log(
    `Legacy property loans: ${result.read} read, ${result.inserted} inserted, ${
      result.read - result.inserted
    } already present.`,
  );
}

main()
  .catch((error: unknown) => {
    // Never print the driver message: it could carry row values.
    console.error(
      error instanceof Error ? `Backfill failed (${error.name}).` : "Backfill failed.",
    );
    process.exitCode = 1;
  })
  .finally(() => {
    // Nothing to close explicitly: the Prisma client is released with the process.
  });
