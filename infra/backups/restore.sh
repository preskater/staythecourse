#!/bin/sh
# Restore a backup produced by backup.sh into a target database.
#
# Usage (from the repository root):
#   ./infra/backups/restore.sh <dump-file> <target-database>
#
# Safety (M19-04):
#   1. the dump's .sha256 sidecar is required and checked before anything else;
#   2. the dump is restored with --exit-on-error into a temporary staging database
#      and checked for tables and migrations there;
#   3. only a successful staging restore replaces the target (drop then rename).
# A missing/corrupt archive or a failed restore leaves the target database untouched
# and removes the staging database. The target name is letters, digits and underscores.
#
# DB_CONTAINER=<name> restores into that container instead of the compose `db`
# service, which is how a restore is rehearsed on a throwaway database; the
# backup cycle test and the runbook in docs/operations/backup-restore.md use it.

set -eu

DUMP_FILE="${1:?usage: restore.sh <dump-file> <target-database>}"
TARGET_DB="${2:?usage: restore.sh <dump-file> <target-database>}"
DB_SERVICE="${DB_SERVICE:-db}"
DB_USER="${POSTGRES_USER:-dashboard}"
STAGING_DB="restore_staging_$$"
STAGING_CREATED=0

if ! printf '%s' "${TARGET_DB}" | LC_ALL=C grep -Eq '^[A-Za-z_][A-Za-z0-9_]*$'; then
  echo "Invalid target database name: ${TARGET_DB} (letters, digits and underscores only)" >&2
  exit 1
fi

if [ ! -f "${DUMP_FILE}" ]; then
  echo "Dump file not found: ${DUMP_FILE}" >&2
  exit 1
fi

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Integrity first: a missing or mismatched checksum never reaches the database.
if [ ! -f "${DUMP_FILE}.sha256" ]; then
  echo "Checksum file not found: ${DUMP_FILE}.sha256. Target '${TARGET_DB}' was not touched." >&2
  exit 1
fi
EXPECTED_SUM="$(cut -d' ' -f1 < "${DUMP_FILE}.sha256")"
ACTUAL_SUM="$(sha256 "${DUMP_FILE}")"
if [ "${EXPECTED_SUM}" != "${ACTUAL_SUM}" ]; then
  echo "Checksum mismatch: the archive is corrupt or was modified. Target '${TARGET_DB}' was not touched." >&2
  exit 1
fi

db_exec() {
  if [ -n "${DB_CONTAINER:-}" ]; then
    docker exec -i "${DB_CONTAINER}" "$@"
  else
    docker compose exec -T "${DB_SERVICE}" "$@"
  fi
}

cleanup() {
  if [ "${STAGING_CREATED}" = "1" ]; then
    db_exec psql --username="${DB_USER}" --dbname=postgres \
      -c "DROP DATABASE IF EXISTS \"${STAGING_DB}\";" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

echo "Restoring ${DUMP_FILE} into staging database ${STAGING_DB} in ${DB_CONTAINER:-service ${DB_SERVICE}}"
db_exec psql --username="${DB_USER}" --dbname=postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"${STAGING_DB}\";" \
  -c "CREATE DATABASE \"${STAGING_DB}\";" >/dev/null
STAGING_CREATED=1

if ! db_exec pg_restore --username="${DB_USER}" --dbname="${STAGING_DB}" --no-owner --exit-on-error \
  < "${DUMP_FILE}" >/dev/null 2>&1; then
  echo "Restore failed: the archive cannot be loaded. Target '${TARGET_DB}' was not touched." >&2
  exit 1
fi

query_staging() {
  db_exec psql --username="${DB_USER}" --dbname="${STAGING_DB}" -tA -c "$1" 2>/dev/null | tr -d '\r'
}

STAGED_TABLES="$(query_staging "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'" || true)"
if [ -z "${STAGED_TABLES}" ] || [ "${STAGED_TABLES}" -le 0 ] 2>/dev/null; then
  echo "Restore failed: the archive restored no table. Target '${TARGET_DB}' was not touched." >&2
  exit 1
fi
HAS_HISTORY="$(query_staging "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = '_prisma_migrations'" || true)"
if [ "${HAS_HISTORY}" != "1" ]; then
  echo "Restore failed: no _prisma_migrations table in the archive. Target '${TARGET_DB}' was not touched." >&2
  exit 1
fi
FAILED_MIGRATIONS="$(query_staging "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL" || true)"
if [ "${FAILED_MIGRATIONS}" != "0" ]; then
  echo "Restore failed: the backup contains a failed migration or its migration history is unreadable. Target '${TARGET_DB}' was not touched." >&2
  exit 1
fi

echo "Staging restore succeeded (${STAGED_TABLES} tables); replacing '${TARGET_DB}'"
if ! db_exec psql --username="${DB_USER}" --dbname=postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"${TARGET_DB}\";" \
  -c "ALTER DATABASE \"${STAGING_DB}\" RENAME TO \"${TARGET_DB}\";" >/dev/null; then
  echo "Restore failed: could not replace '${TARGET_DB}' (is it in use?). The staging database was removed." >&2
  exit 1
fi
STAGING_CREATED=0

echo "Restore finished. A restore test must be run before going to production."
