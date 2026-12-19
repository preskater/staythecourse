#!/bin/sh
# Restore a backup produced by backup.sh into a target database.
#
# Usage (from the repository root):
#   ./infra/backups/restore.sh <dump-file> <target-database>
#
# Safety (M19-04, hardened):
#   1. the dump's .sha256 sidecar is required and checked before anything else;
#   2. the dump is restored with --exit-on-error into a temporary staging database
#      and checked for tables and migrations there;
#   3. only a successful staging restore replaces the target (drop then rename);
#   4. RESTORE_CONFIRM_TARGET must equal the target database name, and system
#      databases (postgres, template0, template1) are always refused;
#   5. when the target already exists, it is dumped first to RESTORE_SAFETY_DIR
#      (default BACKUP_DIR or infra/backups) with a .sha256 sidecar; if that dump
#      fails the restore stops unless RESTORE_ALLOW_UNREADABLE_TARGET=true.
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

case "${TARGET_DB}" in
  postgres|template0|template1)
    echo "Refusing to replace system database '${TARGET_DB}'." >&2
    exit 1
    ;;
esac

if [ "${RESTORE_CONFIRM_TARGET:-}" != "${TARGET_DB}" ]; then
  echo "Refusing to replace '${TARGET_DB}': set RESTORE_CONFIRM_TARGET=${TARGET_DB} to confirm." >&2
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

# A restore replaces a database: keep the current target first, when it exists, so a
# mistake or a recovery from a bad state still has a fresh dump to go back to.
SAFETY_DIR="${RESTORE_SAFETY_DIR:-${BACKUP_DIR:-infra/backups}}"
TARGET_EXISTS="$(db_exec psql --username="${DB_USER}" --dbname=postgres -tA \
  -c "SELECT count(*) FROM pg_database WHERE datname = '${TARGET_DB}'" | tr -d '\r')"
if [ "${TARGET_EXISTS}" = "1" ]; then
  mkdir -p "${SAFETY_DIR}"
  SAFETY_FILE="${SAFETY_DIR}/${TARGET_DB}-pre-restore-$(date -u +%Y%m%dT%H%M%SZ).dump"
  echo "Target '${TARGET_DB}' exists: writing pre-restore safety backup ${SAFETY_FILE}"
  if db_exec pg_dump --username="${DB_USER}" --dbname="${TARGET_DB}" --format=custom --no-owner \
    > "${SAFETY_FILE}.partial"; then
    mv "${SAFETY_FILE}.partial" "${SAFETY_FILE}"
    echo "$(sha256 "${SAFETY_FILE}")  $(basename "${SAFETY_FILE}")" > "${SAFETY_FILE}.sha256"
    echo "Safety backup written: ${SAFETY_FILE}"
  else
    rm -f "${SAFETY_FILE}.partial"
    if [ "${RESTORE_ALLOW_UNREADABLE_TARGET:-false}" = "true" ]; then
      echo "WARNING: pre-restore safety backup failed; continuing because RESTORE_ALLOW_UNREADABLE_TARGET=true." >&2
    else
      echo "Restore failed: pre-restore safety backup of '${TARGET_DB}' failed. Target was not touched. Set RESTORE_ALLOW_UNREADABLE_TARGET=true to override." >&2
      exit 1
    fi
  fi
fi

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
