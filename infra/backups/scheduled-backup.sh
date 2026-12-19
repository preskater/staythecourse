#!/bin/sh
# Scheduled backup wrapper: dump, verify the new dump, optional operator hook.
#
# Usage (from anywhere; paths resolve from the script location):
#   ./infra/backups/scheduled-backup.sh [output-directory]
#
# Runs backup.sh, then verify.sh on the dump it just wrote. Exit status is non-zero
# when either step fails. The post-verify hook is optional and operator-controlled;
# it receives BACKUP_FILE and BACKUP_VERIFICATION in its environment.

set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

OUTPUT_DIR="${1:-${BACKUP_DIR:-infra/backups}}"
BACKUP_OUTPUT="$(./infra/backups/backup.sh "${OUTPUT_DIR}")"
printf '%s\n' "${BACKUP_OUTPUT}"

DUMP="$(printf '%s\n' "${BACKUP_OUTPUT}" | sed -n 's/^Backup written: \([^ ]*\) .*/\1/p' | tail -1)"
[ -n "${DUMP}" ] || { echo "scheduled-backup: could not resolve the new dump path" >&2; exit 1; }

./infra/backups/verify.sh "${DUMP}"

if [ -n "${BACKUP_POST_VERIFY_HOOK:-}" ]; then
  BACKUP_FILE="${DUMP}" BACKUP_VERIFICATION="${DUMP%.dump}.verification.json" \
    sh -c "${BACKUP_POST_VERIFY_HOOK}"
fi

if [ "${BACKUP_RECORD_AUDIT:-false}" = "true" ]; then
  if ! npm run --silent audit:operation -- backup.run SUCCESS; then
    echo "scheduled-backup: audit:operation failed; the backup itself is verified" >&2
  fi
fi
