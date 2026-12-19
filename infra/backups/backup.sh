#!/bin/sh
# Logical backup of the dashboard database.
#
# Usage (from the repository root):
#   ./infra/backups/backup.sh [output-directory]
#
# The dump is written outside the database container, on the host, so that a
# container rebuild never destroys a backup. Backups are git-ignored: never
# commit a dump, it contains personal financial data.
#
# Next to each dump, two small files describe it (SO-04), without any data:
#   dashboard-<timestamp>.dump.sha256  checksum, checked first by verify.sh
#   dashboard-<timestamp>.json         timestamp, size, checksum, tool versions,
#                                      source table and migration counts (counts only)
# A backup is only "verified" once ./infra/backups/verify.sh has restored it.
#
# DB_CONTAINER=<name> dumps from that container instead of the compose `db`
# service; the backup cycle test uses it with a throwaway container.

set -eu

COMPOSE_PROJECT="${COMPOSE_PROJECT:-dashboard}"
DB_SERVICE="${DB_SERVICE:-db}"
DB_NAME="${POSTGRES_DB:-dashboard}"
DB_USER="${POSTGRES_USER:-dashboard}"
OUTPUT_DIR="${1:-infra/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-0}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUTPUT_FILE="${OUTPUT_DIR}/dashboard-${TIMESTAMP}.dump"

case "${RETENTION_DAYS}" in
  ''|*[!0-9]*)
    echo "Invalid BACKUP_RETENTION_DAYS: ${RETENTION_DAYS} (expected a non-negative integer)" >&2
    exit 1
    ;;
esac

db_exec() {
  if [ -n "${DB_CONTAINER:-}" ]; then
    docker exec -i "${DB_CONTAINER}" "$@"
  else
    docker compose exec -T "${DB_SERVICE}" "$@"
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

mkdir -p "${OUTPUT_DIR}"

echo "Dumping '${DB_NAME}' from ${DB_CONTAINER:-service ${DB_SERVICE}} to ${OUTPUT_FILE}"

# Written under a temporary name and renamed only once complete: a failed dump never
# leaves a truncated file that looks like a backup.
db_exec pg_dump --username="${DB_USER}" --dbname="${DB_NAME}" --format=custom --no-owner \
  > "${OUTPUT_FILE}.partial"
mv "${OUTPUT_FILE}.partial" "${OUTPUT_FILE}"

CHECKSUM="$(sha256 "${OUTPUT_FILE}")"
SIZE="$(wc -c < "${OUTPUT_FILE}" | tr -d ' ')"
PG_DUMP_VERSION="$(db_exec pg_dump --version | tr -d '\r"')"
SERVER_VERSION="$(db_exec psql --username="${DB_USER}" --dbname="${DB_NAME}" -tA -c 'SHOW server_version' | tr -d '\r"')"
# Coverage counts only (no data): verify.sh compares the restored database with them.
TABLES="$(db_exec psql --username="${DB_USER}" --dbname="${DB_NAME}" -tA \
  -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'" | tr -d '\r')"
MIGRATIONS="$(db_exec psql --username="${DB_USER}" --dbname="${DB_NAME}" -tA \
  -c "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL" | tr -d '\r')"

# Same format as `sha256sum`, so `sha256sum -c` works on it too.
echo "${CHECKSUM}  $(basename "${OUTPUT_FILE}")" > "${OUTPUT_FILE}.sha256"

cat > "${OUTPUT_DIR}/dashboard-${TIMESTAMP}.json" <<EOF
{
  "file": "$(basename "${OUTPUT_FILE}")",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "sizeBytes": ${SIZE},
  "sha256": "${CHECKSUM}",
  "pgDump": "${PG_DUMP_VERSION}",
  "serverVersion": "${SERVER_VERSION}",
  "tables": ${TABLES},
  "migrations": ${MIGRATIONS},
  "format": "custom"
}
EOF

echo "Backup written: ${OUTPUT_FILE} (${SIZE} bytes, sha256 ${CHECKSUM})"

# Optional retention: prune old dump + sidecar sets by the timestamp in their file
# name. The dump just written is never removed. Unset or 0 keeps every backup.
if [ "${RETENTION_DAYS}" -gt 0 ]; then
  CUTOFF_EPOCH=$(( $(date -u +%s) - RETENTION_DAYS * 86400 ))
  CUTOFF="$(date -u -d "@${CUTOFF_EPOCH}" +%Y%m%dT%H%M%SZ 2>/dev/null || date -u -r "${CUTOFF_EPOCH}" +%Y%m%dT%H%M%SZ)"
  for OLD_DUMP in "${OUTPUT_DIR}"/dashboard-*.dump; do
    [ -f "${OLD_DUMP}" ] || continue
    [ "${OLD_DUMP}" = "${OUTPUT_FILE}" ] && continue
    OLD_TS="$(basename "${OLD_DUMP}")"
    OLD_TS="${OLD_TS#dashboard-}"
    OLD_TS="${OLD_TS%.dump}"
    case "${OLD_TS}" in
      [0-9]*T[0-9]*Z) ;;
      *) continue ;;
    esac
    if awk -v old="${OLD_TS}" -v cutoff="${CUTOFF}" 'BEGIN { exit !(old < cutoff) }'; then
      rm -f "${OLD_DUMP}" "${OLD_DUMP}.sha256" "${OLD_DUMP%.dump}.json" "${OLD_DUMP%.dump}.verification.json"
      echo "Pruned backup older than ${RETENTION_DAYS} days: $(basename "${OLD_DUMP}")"
    fi
  done
fi

echo "It is not verified yet. Verify it with: ./infra/backups/verify.sh ${OUTPUT_FILE}"
