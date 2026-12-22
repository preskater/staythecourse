# Legacy property loans → unified loan registry (M21-06)

Property financing moved from the legacy `PropertyLoan` table to the unified `Loan`
registry. `PropertyLoan` and its rows are **left untouched** in this change: they are
the rollback path. Every legacy row is copied once into `Loan` with
`legacyPropertyLoanId` set; the property page, its KPIs and the dashboard summary now
read `Loan` through the real-estate adapter.

## Deploy order

1. **Back up and verify the backup** — see [Backup and restore](./backup-restore.md).
   The backup includes the `Loan` table and its new legacy-compatible columns.
2. **Apply the migration** (`db:deploy` or the one-shot `migrate` service, see
   [Migration deployment](./migrations.md)). It only adds nullable columns and indexes
   to `Loan`; `PropertyLoan`, `Transaction` and every other table are untouched.
3. **Run the backfill** (server-side with the database role — never from a browser):

   ```sh
   # Workstation with DATABASE_URL set
   npm run db:backfill-loans

   # Or inside the deployment tooling container
   docker compose --profile full run --rm migrate npm run db:backfill-loans
   ```

   The script prints counts only (`read`, `inserted`, `already present`); it never
   logs an amount, a label, an address or a property identifier. It maps each legacy
   row separately: `interestRate` → `annualRate` (0–100 only, otherwise unknown),
   `paymentAmount` → `recordedPaymentAmount`, `insuranceAmount` →
   `recordedInsuranceAmount` + `FIXED_MONTHLY`/`insuranceMonthlyAmount`, `endDate` and
   the other fields copied, `purpose = REAL_ESTATE_INVESTMENT`, workspace resolved
   from the property. `firstDueDate`, `paymentDay`, `fees`, `lender`, `userId` and
   `archivedAt` stay null; partial legacy rows keep their nulls (unknown, never zero).
4. **Verify**:
   - the script reports the expected number of legacy rows read and the first run
     inserts them;
   - re-running `npm run db:backfill-loans` is safe and reports `0 inserted` (the unique
     `legacyPropertyLoanId` index and `skipDuplicates` make it idempotent);
   - open a property page and the « Prêts » table in the registry: migrated loans show
     the same amounts, currency, rate, term and insurance as before.

## Rollback

1. **Stop the application and restore the previous deployment.** The previous
   application reads `PropertyLoan`, which was never modified.
2. Optionally remove the backfilled rows (mutating — take a verified backup first):

   ```sql
   DELETE FROM "Loan" WHERE "legacyPropertyLoanId" IS NOT NULL;
   ```

   This touches no `PropertyLoan` row and no transaction. Loans created or edited only
   in the unified registry after the switch exist only in `Loan`: the pre-switch
   deployment will not show them. Export or copy those rows before rolling back if
   they must be kept.
3. The additive columns on `Loan` may stay; the previous application ignores them. The
   migration's rollback block (dropping the two indexes and four columns) is documented
   in `prisma/migrations/20261223090000_add_legacy_loan_fields/migration.sql`.

## Later

Dropping `PropertyLoan` is a separate follow-up, only after one release, once a backup
and restore test has proven the unified registry is the only source of truth. Nothing
in this change drops or rewrites the legacy table.
