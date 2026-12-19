# Backup and restore

Take a logical backup, prove it restores, and recover a database from one. The scripts
live in `infra/backups/`; this page is the operator procedure. Script internals and the
file format are documented in [infra/backups/README.md](../../infra/backups/README.md).

A dump contains personal financial data. It is git-ignored, excluded from the Docker
build context, and must never be committed, attached to a ticket or pasted into chat.

## What a backup covers

`pg_dump` dumps the whole database, so every table of the current schema is in the
archive. The restore drill (M19-04) explicitly covers:

| Domain | Tables |
| --- | --- |
| Workspaces and access | `Workspace`, `WorkspaceMember`, `WorkspaceModule`, `WorkspaceEntitlement`, `WorkspaceOnboarding`, `OnboardingStepRecord` |
| Budget and record scopes | `Account`, `Category`, `Transaction` (private and shared scopes), `Budget`, `BudgetRecommendation` |
| Commercial and delivery | `Client`, `Project`, `RevenueDocument`, `RevenuePayment`, `CostEntry`, `CostAllocation` |
| Agents | `Agent`, `AgentVersion`, `AgentRun`, `AgentPolicy`, `AgentPolicyOverride` (and the run–cost link `AgentRunCost`) |
| Encrypted-secret metadata | `IntegrationConnection`, `AiProviderConnection`, `BillingConnection`, `BankConnection` + `BankIdentity` |
| Bank tables (M20) | `BankConnection`, `BankIdentity`, `BankAuthorizationState`, `BankAccountLink`, `BankIgnoredTransaction`; imported bank transactions are ordinary `Transaction` rows |

`verify.sh` checks that the critical list above exists in the restored database and
compares the restored table and migration counts with the counts `backup.sh` recorded
in the `.json` metadata. A dump that predates a required table fails coverage and must
be brought up to date through the normal migration procedure rather than restored as
the final state.

### Key custody

The dump never contains environment secrets: no `INTEGRATION_ENCRYPTION_KEY`,
`AUTH_SECRET`, `FINAPI_*` credential, `SEED_OWNER_PASSWORD` or `DEMO_OWNER_PASSWORD`.
Provider tokens and the finAPI identities are stored **encrypted** in the archive
(AES-256-GCM ciphertext in `IntegrationConnection.credentialsCiphertext`,
`AiProviderConnection.credentialsCiphertext`, `BillingConnection.credentialsCiphertext`,
`BankIdentity.usernameCiphertext` / `passwordCiphertext`).

- Restoring on a fresh stack requires the **same** `INTEGRATION_ENCRYPTION_KEY` that was
  active when the backup was taken, injected through the service environment. Rows are
  restored without it, but the ciphertext stays unreadable: each token or bank identity
  must then be re-entered / the bank reconnected.
- A wrong key fails decryption the same way; it never yields a usable secret.
- Keep the key (and `AUTH_SECRET`) in a separate secret store or password manager,
  never next to the dumps, never inside the backup directory or repository. Losing the
  key does not make the dump unusable — it only makes every encrypted secret unusable.
- Rotating the key breaks the readability of secrets in older dumps; re-enter the
  tokens or reconnect the bank after restoring one, then consider taking a fresh verified
  backup with the new key.

## What the scripts do

| Script | Effect |
| --- | --- |
| `./infra/backups/backup.sh [output-directory]` | `pg_dump` in custom format, written on the host with a `.sha256` and a `.json` metadata file next to it (including source table and migration counts). Default directory: `infra/backups`. With `BACKUP_RETENTION_DAYS=<n>` set to a positive integer, prunes complete dump sets older than `n` days after writing the new one (the new dump is never pruned; unset or `0` keeps everything). |
| `./infra/backups/verify.sh <dump-file>` | Checks the checksum, restores into a throwaway PostgreSQL container, checks the required tables and the metadata counts, and writes `<dump>.verification.json` with `"status": "verified"` or `"failed"`. Diagnostics reads this result for the newest dump. |
| `./infra/backups/restore.sh <dump-file> <target-database>` | Verifies the `.sha256`, requires `RESTORE_CONFIRM_TARGET=<target-database>`, refuses system databases (`postgres`, `template0`, `template1`), dumps an existing target to `<target-database>-pre-restore-<timestamp>.dump` (plus `.sha256`) in `RESTORE_SAFETY_DIR` (default `BACKUP_DIR` or `infra/backups`) before touching it, restores into a staging database with `--exit-on-error`, checks tables/migrations there, and only then replaces the target. If the safety dump fails the restore stops unless `RESTORE_ALLOW_UNREADABLE_TARGET=true`. Corrupt archives and failed restores leave the target untouched. |
| `./infra/backups/scheduled-backup.sh [output-directory]` | Runs `backup.sh`, then `verify.sh` on the dump it just wrote; exits non-zero if either fails. Optional `BACKUP_POST_VERIFY_HOOK` receives `BACKUP_FILE` and `BACKUP_VERIFICATION` (for encryption/off-host copy); `BACKUP_RECORD_AUDIT=true` records `backup.run SUCCESS` best-effort. Scheduler examples are in `infra/backups/systemd/`. |
| `./infra/backups/test-backup-cycle.sh` | Automated end-to-end test of the scripts on a throwaway stack (CI runs it), with the new-world fixture, retention pruning, the scheduled wrapper, restore confirmation and safety dump, exact scope/amount/secret verification and corrupt-archive failure paths. |

`backup.sh`, `restore.sh` and `scheduled-backup.sh` target the compose `db` service by
default. Set `DB_CONTAINER=<name>` to target a throwaway container instead; that is how
the restore rehearsal below stays away from real data. They do not read `.env`: export
`POSTGRES_USER` / `POSTGRES_DB` when they differ from `dashboard`, plus
`BACKUP_RETENTION_DAYS`, `RESTORE_CONFIRM_TARGET`, `RESTORE_SAFETY_DIR` and the other
optional variables when used.

## Record the operation in the audit trail

A backup or restore is an operator procedure, not a web action, so the scripts do not
write the trail themselves (they must keep working without Node). Right after a
successful step, record it through the one server-side helper:

```sh
npm run audit:operation -- backup.run SUCCESS
npm run audit:operation -- restore.run SUCCESS
```

Use `FAILED` when the step failed and `REFUSED` when it was deliberately not attempted.
The command writes an action code, an outcome and no path, dump name or database name.
It needs the same server environment as the application (`DATABASE_URL`, `AUTH_SECRET`,
`INTEGRATION_ENCRYPTION_KEY`), and resolves the single workspace; set
`AUDIT_WORKSPACE_ID` only if several exist. Run it from the server's repository checkout
(the database port is published on `127.0.0.1`), not from a machine without those
secrets. The entry is visible on `/audit`, and the operator cleanup keeps it for 365 days
(`AUDIT_RETENTION_DAYS`).

## Take and verify a backup

**Read-only on the database.**

```sh
./infra/backups/backup.sh
./infra/backups/verify.sh infra/backups/dashboard-<timestamp>.dump
```

`backup.sh` prints the new file name; use that timestamp. `verify.sh` needs Docker: it
starts a disposable PostgreSQL container with the image read from `compose.yaml`, with
no published port and no volume, and removes it at the end even on failure.

A backup is usable only when its `.verification.json` says `"verified"`. A `"failed"`
result names the reason:

| Reason | Meaning | Action |
| --- | --- | --- |
| `checksum mismatch` | The file changed after it was written (copy, disk, transfer). | Take a new backup; do not use this file. |
| `pg_restore failed` | The archive cannot be loaded even though its checksum is valid. | Take a new backup; compare the `pgDump` and `serverVersion` in the `.json`. |
| `no _prisma_migrations table` | The dump is not a dashboard database. | Check which database was dumped. |
| `the backup contains a failed migration` | The source database had an unresolved failed migration. | Fix the migration first (see [Migration deployment](./migrations.md)). |
| `missing required table: <name>` | The restored schema lacks one of the critical tables (old or incomplete dump). | Take a backup from a migrated database; restore an old dump only through the migration procedure. |
| `restored table count differs from backup metadata` / `restored migration count differs from backup metadata` | The restore did not reproduce the source schema exactly. | Retake the backup; if it repeats, check `pg_dump`/server versions. |

## Rehearse a restore on a throwaway container

**Mutating, on throwaway data only.** This proves a real dump loads without touching the
compose database.

```sh
CONTAINER="presk-o-restore-rehearsal-$$"
docker run -d --rm --name "$CONTAINER" --tmpfs /var/lib/postgresql -p 127.0.0.1::5432 \
  -e POSTGRES_USER=dashboard -e POSTGRES_PASSWORD=dashboard -e POSTGRES_DB=dashboard \
  postgres:18.6-alpine3.24
until docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U dashboard -d dashboard >/dev/null 2>&1; do sleep 1; done

DB_CONTAINER="$CONTAINER" RESTORE_CONFIRM_TARGET=dashboard_restore_check \
  ./infra/backups/restore.sh \
  infra/backups/dashboard-<timestamp>.dump dashboard_restore_check

docker exec "$CONTAINER" psql -U dashboard -d dashboard_restore_check -tA \
  -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';"
docker exec "$CONTAINER" psql -U dashboard -d dashboard_restore_check -tA \
  -c "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL;"

docker rm -f "$CONTAINER"
```

Compare the two counts with `tables` and `migrations` in the dump's
`.verification.json`. `restore.sh` already verifies the checksum and restores into a
staging database first: a corrupt archive creates no change in the target, which is
replaced only after the staged restore and its sanity checks succeed.

The automated `test-backup-cycle.sh` runs the same steps with a new-world fixture
(private/shared budget rows, a budget recommendation, projects/invoices/costs/
allocations, an agent with version/run/policy/override, and encrypted-secret metadata
for integration, AI, billing and bank). After `restore.sh` it verifies exact scopes and
amounts, workspace isolation, the agent run–cost link, and that every restored
ciphertext decrypts with the same `INTEGRATION_ENCRYPTION_KEY` while a wrong key fails.
It also checks that corrupt archives are rejected by both `verify.sh` and `restore.sh`
without touching the target database.

## Recover a deployment

**Mutating.** This replaces the current database content with the dump. Read the whole
sequence before starting.

1. **Identify the dump**: the newest one whose `.verification.json` says `"verified"`.
   If none is verified, run `verify.sh` on the candidate first, and prefer a second
   candidate if it fails.
2. **Stop the application** so no session keeps the database open:
   ```sh
   docker compose --profile full stop app
   ```
   Without this, `DROP DATABASE` fails with `database "…" is being accessed by other
   users`.
3. **Preserve the current state when possible**, even if it is damaged:
   ```sh
   ./infra/backups/backup.sh /tmp/incident
   ```
   If the dump fails, record why; a failing dump is itself diagnostic evidence. This
   directory is outside the repository and contains personal data: delete it once the
   incident is closed.
4. **Restore** into the database named by `POSTGRES_DB` (export it first when it is not
   `dashboard`, because the script does not read `.env`). The target exists, so
   `restore.sh` first dumps it automatically to
   `infra/backups/<target>-pre-restore-<timestamp>.dump` (plus `.sha256`) unless
   `RESTORE_SAFETY_DIR` points elsewhere; if that safety dump fails the restore stops.
   ```sh
   TARGET_DB="${POSTGRES_DB:-dashboard}"
   RESTORE_CONFIRM_TARGET="${TARGET_DB}" ./infra/backups/restore.sh \
     infra/backups/dashboard-<timestamp>.dump "${TARGET_DB}"
   ```
   The pre-restore safety dump contains personal data: keep it with the other dumps and
   delete it once the incident is closed.
5. **Start the application** so the one-shot services run in order:
   ```sh
   docker compose --profile full up -d
   ```
   `migrate` applies any migration newer than the dump; `seed` refreshes the owner name
   and keeps the stored password unless `SEED_OWNER_FORCE_PASSWORD=true` (keep it
   `false` during a recovery).
6. **Verify the restored system**:
   - sign in with the owner account;
   - open **Diagnostic** (`/diagnostics`) and confirm database and migrations are OK;
   - spot-check a data page: the budget month totals, the last transactions, one
     property;
   - compare the newest operation date with the dump's creation date: anything created
     after that dump is legitimately absent.
7. **Take a new backup and verify it**. The restored database is now the baseline:
   ```sh
   ./infra/backups/backup.sh
   ./infra/backups/verify.sh infra/backups/dashboard-<new-timestamp>.dump
   ```

### If the restore fails

| Symptom | Cause and action |
| --- | --- |
| `database "…" is being accessed by other users` | The app or another client is connected. Stop `app` and retry; the target was not dropped and the staging database was removed. |
| `Dump file not found` | Wrong path; scripts run from the repository root. |
| `Checksum file not found` / `Checksum mismatch` | The `.sha256` sidecar is missing or the archive changed. The target was not touched; take or fetch a complete verified backup. |
| `Restore failed: the archive cannot be loaded` | Valid checksum over a corrupt archive; the staging restore failed and the target was not touched. Take a new backup. |
| `Restore failed: no _prisma_migrations table` / `failed migration` | The archive is not a migrated dashboard database (or carries a failed migration). Target untouched. |
| `Invalid target database name` | Use letters, digits and underscores only. |
| `Refusing to replace '…': set RESTORE_CONFIRM_TARGET=…` | Confirmation missing or typo; set `RESTORE_CONFIRM_TARGET` to the exact target database name. |
| `Refusing to replace system database '…'` | `postgres`, `template0` and `template1` are never valid restore targets. |
| `Restore failed: pre-restore safety backup of '…' failed` | The target could not be dumped before replacement, so it was left untouched. Investigate the target or set `RESTORE_ALLOW_UNREADABLE_TARGET=true` only deliberately. |
| `role "…" does not exist` | `POSTGRES_USER` does not match the database role. Export the right value. |
| `pg_restore: error: unsupported version` | The dump was produced by a newer PostgreSQL major. Use a matching image / `POSTGRES_IMAGE`, see the upgrade notes in [infra/backups/README.md](../../infra/backups/README.md). |
| Restore succeeds but pages error | The dump predates a migration; step 5 must run `migrate`. Check `/diagnostics`. |
| Provider/bank tokens unreadable after restore | The restored environment uses a different or missing `INTEGRATION_ENCRYPTION_KEY`. Rows are intact; re-enter tokens or reconnect the bank, see Key custody above. |

## What is still manual

- **Installing the schedule.** `scheduled-backup.sh` runs dump + verification and
  optional post-verify hook; examples for systemd (`infra/backups/systemd/`, including
  `backup.env.example`) and cron (`staythecourse-backup.cron`) ship with the repository.
  Nothing installs or enables them: install the unit/timer or cron entry on the server
  and alert on a non-zero exit.
- **Retention policy.** Set `BACKUP_RETENTION_DAYS` (for example 14 or 30) to prune old
  dump sets when a new backup is written; unset keeps everything. The newest dump is
  never pruned. There is no weekly/monthly rotation scheme.
- **Off-host storage.** Dumps stay on the same disk as the database. Use the
  `BACKUP_POST_VERIFY_HOOK` (or an external job) to copy them encrypted to another host
  or object storage.
- **Key custody.** `INTEGRATION_ENCRYPTION_KEY` and `AUTH_SECRET` live in the deployment
  environment or a secret store, never beside a dump; restoring encrypted metadata on a
  fresh stack depends on having the same key available separately.
- **Encryption at rest of the dump itself.** The archive is a logical dump containing
  personal financial data; it relies on the storage's encryption and access control.
- **Restore tests.** Run a rehearsal on a schedule, not only once. An untested backup is
  a hope.
