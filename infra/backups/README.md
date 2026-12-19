# Backups

Scripts and procedures only. **Never commit an actual backup**: a dump contains
personal financial data. Dumps, checksums and metadata are git-ignored and excluded
from the Docker build context; CI never uploads one as an artifact.

The operator procedures that use these scripts — including a restore rehearsal on a
throwaway container and the recovery sequence for a deployment — are in
[../../docs/operations/backup-restore.md](../../docs/operations/backup-restore.md).

- `backup.sh` — logical `pg_dump` (custom format) written to this directory on the host,
  with a checksum and a metadata file (including source table and migration counts)
  next to it. `BACKUP_RETENTION_DAYS=<n>` (optional, default off) prunes complete dump
  sets older than `n` days after writing the new dump; the new dump is never pruned.
- `verify.sh` — proves a dump is restorable by restoring it into a throwaway container,
  checks the required new-world tables exist and compares the restored table/migration
  counts with the metadata. It writes the `.verification.json` sidecar read by the
  diagnostics page for the newest dump.
- `restore.sh` — verifies the `.sha256`, requires `RESTORE_CONFIRM_TARGET=<target>` and
  refuses system databases, dumps an existing target to a pre-restore safety file under
  `RESTORE_SAFETY_DIR` (default `BACKUP_DIR` or `infra/backups`), restores with
  `--exit-on-error` into a staging database, checks tables/migrations there, then
  replaces the target. A corrupt archive or failed restore leaves the target untouched.
  `DB_CONTAINER=<name>` restores into a throwaway container instead of the compose `db`
  service, which is how a recovery is rehearsed without touching real data.
- `scheduled-backup.sh` — scheduler wrapper: runs `backup.sh`, then `verify.sh` on the
  new dump, then an optional `BACKUP_POST_VERIFY_HOOK` (trusted shell code, receives
  `BACKUP_FILE` and `BACKUP_VERIFICATION`, for encryption or off-host copy) and optional
  `BACKUP_RECORD_AUDIT=true` (`audit:operation -- backup.run SUCCESS`, best-effort).
  Scheduler examples: `systemd/staythecourse-backup.{service,timer}`,
  `systemd/backup.env.example` and `systemd/staythecourse-backup.cron`.
- `test-backup-cycle.sh` — end-to-end test of the above on a throwaway stack (CI),
  with `prisma/backup-fixture.ts` covering new-world scopes, amounts, agents,
  recommendations and encrypted-secret metadata, retention pruning, the scheduled
  wrapper, restore confirmation and pre-restore safety dump, plus corrupt-archive
  failure paths.

## Procedure

```sh
./infra/backups/backup.sh
./infra/backups/verify.sh infra/backups/dashboard-<timestamp>.dump
```

A backup is **verified only after `verify.sh` succeeded on it**. Until then it is a
hope, not a backup.

## What each backup leaves behind

| File | Written by | Content |
| --- | --- | --- |
| `dashboard-<timestamp>.dump` | `backup.sh` | the data (sensitive) |
| `dashboard-<timestamp>.dump.sha256` | `backup.sh` | checksum, `sha256sum -c` format |
| `dashboard-<timestamp>.json` | `backup.sh` | creation time, size, checksum, `pg_dump` and server versions, source table and migration counts |
| `dashboard-<timestamp>.verification.json` | `verify.sh` | `"status": "verified"` or `"failed"` with the reason, image used, counts of tables, migrations and rows |

None of the small files contains data: only counts, versions and checksums. A dump is
first written as `.partial` and renamed when complete, so a failed backup never looks
like a valid one.

## How verification works

`verify.sh` fails, writes `"status": "failed"` with the reason, and exits non-zero when:

1. the checksum does not match (corrupt or modified archive);
2. `pg_restore --exit-on-error` cannot load it into a **throwaway** PostgreSQL
   container — same image as `compose.yaml`, unique name, no published port, no
   volume (data in memory), removed at the end even on failure. It never connects to
   the real database;
3. the restored database has no table, no `_prisma_migrations` history, or a failed
   migration;
4. one of the critical new-world tables is missing (workspaces/memberships/modules/
   entitlement/onboarding, budget and scopes, projects/revenue/costs/allocations,
   agents, `BudgetRecommendation`, encrypted-secret metadata tables), or the restored
   table/migration counts differ from the counts recorded in the backup metadata.

`restore.sh` requires `RESTORE_CONFIRM_TARGET` to equal the target name, refuses the
system databases `postgres`, `template0` and `template1`, and refuses a missing or
mismatched `.sha256` before touching any database. When the target already exists it
first dumps it to `RESTORE_SAFETY_DIR/<target>-pre-restore-<timestamp>.dump` with a
`.sha256` sidecar; if that dump fails the restore stops unless
`RESTORE_ALLOW_UNREADABLE_TARGET=true`. It then loads the archive into a staging
database with `--exit-on-error`, checks tables and migrations there, and only then
drops/renames the target. Any failure removes the staging database and leaves the
target untouched. The safety dump contains personal data: keep it with the other dumps
and delete it when no longer needed.

Reading a failure: the `reason` field says which step stopped. A checksum mismatch
means the file changed since `backup.sh` wrote it (copy, disk, transfer): take a new
backup. A restore failure with a valid checksum means the dump itself is unusable:
take a new backup and check the `pg_dump` and server versions in its `.json`.

## Restore test in CI

The `backup-restore` job of `.github/workflows/ci.yml` runs
`./infra/backups/test-backup-cycle.sh` on every pull request: it seeds a throwaway
database with fictitious data (real migrations, fictitious owner, demo workspace and
`prisma/backup-fixture.ts`), backs it up, verifies the metadata/coverage and key
hygiene, rehearses `restore.sh` on another database of the same throwaway container,
then runs the fixture `verify` (exact scopes, amounts, workspace isolation, agent
links, ciphertext decryption with the same key and refusal of a wrong key). It also
checks retention pruning, the scheduled wrapper with its post-verify hook, the restore
confirmation requirement and the pre-restore safety dump, that a truncated archive is
rejected by its checksum, that a corrupt archive with a recomputed checksum is rejected
by `pg_restore`, and that `restore.sh` rejects a wrongly checksummed, checksum-less or
corrupt archive without touching the target database or leaving a staging database. A
failure there fails the pull request.

The drill uses fictitious secrets only; `INTEGRATION_ENCRYPTION_KEY` is injected by
the script and is never written into the dump metadata or verification files. In
production the key lives in the deployment environment or a secret store, never beside
a dump: a restore on a fresh stack needs the same key to read encrypted-secret
metadata.

Locally, after `npm ci`, the same script runs in about 20 seconds. Without Docker it
prints `SKIPPED` (and fails in CI, where Docker is required).

### Manual procedure without Docker in CI

On a machine with Docker: run `./infra/backups/backup.sh`, then `verify.sh` on the new
dump, and keep the `.verification.json` next to it. Do this after every schema change
and on a regular schedule, not only once.

## Scheduling and retention

`./infra/backups/scheduled-backup.sh` is the entry point for an external scheduler: it
dumps, verifies the dump it just wrote and fails non-zero if either step fails. It
never reads `.env`; the scheduler environment (for example an `EnvironmentFile` copied
from `systemd/backup.env.example`, `chmod 600`) provides `BACKUP_DIR`,
`BACKUP_RETENTION_DAYS`, `POSTGRES_USER` / `POSTGRES_DB` and `DB_CONTAINER` if needed.
The systemd unit/timer and `/etc/cron.d` examples in `systemd/` are templates: nothing
installs or enables them, and no alerting is wired; the operator installs one and
alerts on a non-zero exit.

- **Retention:** `BACKUP_RETENTION_DAYS=<n>` makes `backup.sh` prune complete older
  sets (`.dump`, `.sha256`, `.json`, `.verification.json`) by the timestamp in their
  file name after writing the new dump. Unset or `0` keeps every backup, and the newest
  dump is never pruned.
- **Post-verify hook:** `BACKUP_POST_VERIFY_HOOK` is trusted shell code from the
  operator environment, run after verification with `BACKUP_FILE` and
  `BACKUP_VERIFICATION` exported. Use it to encrypt the dump and copy it off-host; the
  scripts ship no encryption or upload logic themselves.
- **Audit:** `BACKUP_RECORD_AUDIT=true` calls `npm run audit:operation -- backup.run
  SUCCESS` after a verified backup; it needs the server environment and is best-effort
  (a failure is reported on stderr without hiding the verified backup).
- **Diagnostics:** the application reads only the newest dump's file name and its
  `.verification.json` (`status`, `checkedAt`) under `BACKUP_DIR`, never the dump.
  Missing/unverified, failed and older-than-7-days states are reported distinctly.

## PostgreSQL major-version upgrades

The compose image keeps data under `/var/lib/postgresql/<major>/docker`, with the
volume mounted once at `/var/lib/postgresql`. Changing the image to a new major
version is therefore a data migration, not a restart: dump the old cluster with
the previous major image, start the new image (it initialises a fresh cluster),
restore the dump and compare row counts. The 17 → 18 migration is described step
by step in `docs/decisions/0002-postgresql-18-data-layout.md`. `verify.sh` and
`test-backup-cycle.sh` read the PostgreSQL image from `compose.yaml`, so a restore is
always tested with the major version that produced the dump (`POSTGRES_IMAGE`
overrides it).

## To plan before production

- Install the scheduler example (systemd timer or cron) and alert on failure.
- Encrypt backups at rest and store them outside the host (object storage, second
  disk) via `BACKUP_POST_VERIFY_HOOK` or an external job.
- Set `BACKUP_RETENTION_DAYS` (for example 14 or 30) and document it; there is no
  weekly/monthly rotation scheme.
- Run a restore test on a regular schedule, not only once: an untested backup is not a backup.
- Backups live on the same disk as the database today: this is a development
  convenience, not a production strategy.
