#!/bin/sh
# End-to-end test of backup.sh and verify.sh on a throwaway stack (SO-04).
#
# Usage (from the repository root, after `npm ci`):
#   ./infra/backups/test-backup-cycle.sh
#
# 1. Starts a throwaway PostgreSQL (in-memory, bound to 127.0.0.1 on a random port),
#    applies the real migrations and seeds FICTITIOUS data: the seed, the demo
#    workspace dataset and the new-world fixture (scopes, amounts, agents,
#    recommendation, encrypted-secret metadata). It never touches the dashboard
#    database or its volume.
# 2. backup.sh dumps it into a temporary directory; verify.sh must accept it, compare
#    counts with the backup metadata, and the metadata must carry no key or secret.
# 3. restore.sh must load the same dump into another database of the throwaway
#    container, with the table and migration counts verify.sh reported, and the
#    fixture verify must reproduce every scope, amount, link and ciphertext.
# 4. Failure paths: verify.sh rejects a truncated archive and a truncated archive whose
#    checksum was recomputed; restore.sh rejects a wrongly checksummed, checksum-less or
#    corrupt archive without touching the target database or leaving a staging database.
# Everything is removed at the end. No dump ever leaves the temporary directory.
#
# Without Docker the test is skipped locally, but fails in CI (CI=true).

set -eu

# Same PostgreSQL image as compose.yaml, read from it so the two never drift apart.
IMAGE="${POSTGRES_IMAGE:-$(sed -n 's/^ *image: *\(postgres:[^ ]*\).*/\1/p' compose.yaml | head -1)}"
[ -n "${IMAGE}" ] || { echo "No postgres image found in compose.yaml: set POSTGRES_IMAGE." >&2; exit 1; }
SOURCE="presk-o-backup-test-source-$$"
WORK="$(mktemp -d)"

cleanup() {
  docker rm -f "${SOURCE}" > /dev/null 2>&1 || true
  rm -rf "${WORK}"
}
trap cleanup EXIT INT TERM

if ! docker info > /dev/null 2>&1; then
  if [ "${CI:-}" = "true" ]; then
    echo "FAIL: Docker is required for the backup cycle test in CI." >&2
    exit 1
  fi
  echo "SKIPPED: Docker is not available. See infra/backups/README.md for the manual procedure."
  exit 0
fi

step() { echo; echo "== $1"; }
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}
expect_failure() {
  # $1 label, $2 dump, $3 expected reason fragment
  if ./infra/backups/verify.sh "$2" > "${WORK}/out.txt" 2>&1; then
    echo "FAIL: $1 was accepted" >&2
    exit 1
  fi
  grep -q '"status": "failed"' "${2%.dump}.verification.json" || { echo "FAIL: $1 not recorded as failed" >&2; exit 1; }
  grep -q "$3" "${2%.dump}.verification.json" || { echo "FAIL: $1 failed for an unexpected reason:" >&2; cat "${2%.dump}.verification.json" >&2; exit 1; }
  echo "ok: $1 rejected ($3)"
}

step "Throwaway source database with fictitious data"
docker run -d --rm --name "${SOURCE}" --tmpfs /var/lib/postgresql -p 127.0.0.1::5432 \
  -e POSTGRES_USER=dashboard -e POSTGRES_PASSWORD=dashboard -e POSTGRES_DB=dashboard \
  "${IMAGE}" > /dev/null
TRIES=0
until docker exec "${SOURCE}" pg_isready -h 127.0.0.1 -U dashboard -d dashboard > /dev/null 2>&1; do
  TRIES=$((TRIES + 1))
  [ "${TRIES}" -lt 60 ] || { echo "FAIL: source database not ready" >&2; exit 1; }
  sleep 1
done
PORT="$(docker port "${SOURCE}" 5432/tcp | head -1 | sed 's/.*://')"

# Fictitious values only, scoped to this command: no real .env is read for them.
export DATABASE_URL="postgresql://dashboard:dashboard@127.0.0.1:${PORT}/dashboard?schema=public"
export AUTH_SECRET="backup-cycle-test-fictitious-secret-0123456789"
export INTEGRATION_ENCRYPTION_KEY="YmFja3VwLWN5Y2xlLXRlc3QtZmljdGl0aW91cy1rZXk="
export SEED_OWNER_EMAIL="owner@example.test"
export SEED_OWNER_PASSWORD="Fictitious-Password-2026"
export DEMO_OWNER_EMAIL="demo@example.test"
export DEMO_OWNER_PASSWORD="Demo-Locally-2026"
export DEMO_OWNER_NAME="Compte démo"
npx prisma migrate deploy > /dev/null
npx prisma db seed > /dev/null
npx tsx prisma/demo-reset.ts > /dev/null
npx tsx prisma/backup-fixture.ts seed

step "Backup and verification of a healthy dump"
# A fictitious old backup set checks the optional retention pruning.
printf 'old dump\n' > "${WORK}/dashboard-20200101T000000Z.dump"
printf 'old checksum\n' > "${WORK}/dashboard-20200101T000000Z.dump.sha256"
printf '{}\n' > "${WORK}/dashboard-20200101T000000Z.json"
printf '{}\n' > "${WORK}/dashboard-20200101T000000Z.verification.json"
BACKUP_RETENTION_DAYS=30 DB_CONTAINER="${SOURCE}" ./infra/backups/backup.sh "${WORK}" > /dev/null
if [ -e "${WORK}/dashboard-20200101T000000Z.dump" ] || [ -e "${WORK}/dashboard-20200101T000000Z.json" ]; then
  echo "FAIL: retention did not prune an old backup set" >&2
  exit 1
fi
DUMP="$(ls "${WORK}"/dashboard-*.dump)"
[ -f "${DUMP}" ] || { echo "FAIL: current backup was pruned" >&2; exit 1; }
echo "ok: retention pruned the old backup set and kept the new dump"
[ -f "${DUMP}.sha256" ] || { echo "FAIL: no checksum written" >&2; exit 1; }
[ -f "${DUMP%.dump}.json" ] || { echo "FAIL: no metadata written" >&2; exit 1; }
./infra/backups/verify.sh "${DUMP}"
grep -q '"status": "verified"' "${DUMP%.dump}.verification.json" || { echo "FAIL: healthy dump not marked verified" >&2; exit 1; }
grep -q '"tables": [1-9]' "${DUMP%.dump}.json" || { echo "FAIL: backup metadata has no source table count" >&2; exit 1; }
grep -q '"migrations": [1-9]' "${DUMP%.dump}.json" || { echo "FAIL: backup metadata has no source migration count" >&2; exit 1; }
# Metadata, checksum and verification files never carry the key or a secret plaintext.
for METAFILE in "${DUMP%.dump}.json" "${DUMP%.dump}.verification.json" "${DUMP}.sha256"; do
  if grep -q "${INTEGRATION_ENCRYPTION_KEY}" "${METAFILE}"; then
    echo "FAIL: ${METAFILE} contains the encryption key" >&2; exit 1
  fi
  if grep -q 'fictitious-' "${METAFILE}"; then
    echo "FAIL: ${METAFILE} contains a fixture secret" >&2; exit 1
  fi
done
echo "ok: metadata counts present and no key or secret plaintext in the small files"

step "Scheduled wrapper dumps, verifies and calls the post-verify hook"
HOOK_FILE="${WORK}/hook.txt"
HOOK="./infra/backups/scheduled-backup.sh ${WORK}/scheduled"
if ! DB_CONTAINER="${SOURCE}" POSTGRES_USER=dashboard POSTGRES_DB=dashboard \
  BACKUP_POST_VERIFY_HOOK="printf '%s\\n%s\\n' \"\$BACKUP_FILE\" \"\$BACKUP_VERIFICATION\" > '${HOOK_FILE}'" \
  sh -c "${HOOK}" > "${WORK}/scheduled.log" 2>&1; then
  cat "${WORK}/scheduled.log" >&2
  echo "FAIL: scheduled-backup.sh failed" >&2
  exit 1
fi
SCHEDULED_DUMP="$(sed -n '1p' "${HOOK_FILE}")"
SCHEDULED_VERIFICATION="$(sed -n '2p' "${HOOK_FILE}")"
[ -f "${SCHEDULED_DUMP}" ] && [ -f "${SCHEDULED_VERIFICATION}" ] \
  || { echo "FAIL: scheduled-backup hook was not given the new dump paths" >&2; exit 1; }
grep -q '"status": "verified"' "${SCHEDULED_VERIFICATION}" \
  || { echo "FAIL: scheduled-backup left the new dump unverified" >&2; exit 1; }
echo "ok: scheduled-backup.sh dumped, verified and invoked the hook"

step "Restore rehearsal with restore.sh into the throwaway database"
# DB_CONTAINER keeps the rehearsal off the compose `db` service: the dump is
# restored into a second database of the throwaway container only.
RESTORED_DB="restore_check_$$"
DB_CONTAINER="${SOURCE}" POSTGRES_USER=dashboard \
RESTORE_CONFIRM_TARGET="${RESTORED_DB}" RESTORE_SAFETY_DIR="${WORK}/safety" \
  ./infra/backups/restore.sh "${DUMP}" "${RESTORED_DB}" > /dev/null
count_in_restored() {
  docker exec "${SOURCE}" psql -U dashboard -d "${RESTORED_DB}" -tA -c "$1" | tr -d '\r'
}
RESTORED_TABLES="$(count_in_restored "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")"
RESTORED_MIGRATIONS="$(count_in_restored "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL")"
EXPECTED_TABLES="$(sed -n 's/.*"tables": \([0-9]*\).*/\1/p' "${DUMP%.dump}.verification.json")"
EXPECTED_MIGRATIONS="$(sed -n 's/.*"migrations": \([0-9]*\).*/\1/p' "${DUMP%.dump}.verification.json")"
[ "${RESTORED_TABLES}" = "${EXPECTED_TABLES}" ] || { echo "FAIL: restore.sh restored ${RESTORED_TABLES} tables, expected ${EXPECTED_TABLES}" >&2; exit 1; }
[ "${RESTORED_MIGRATIONS}" = "${EXPECTED_MIGRATIONS}" ] || { echo "FAIL: restore.sh restored ${RESTORED_MIGRATIONS} migrations, expected ${EXPECTED_MIGRATIONS}" >&2; exit 1; }
STAGING_LEFT="$(docker exec "${SOURCE}" psql -U dashboard -d postgres -tA -c "SELECT count(*) FROM pg_database WHERE datname LIKE 'restore_staging_%'" | tr -d '\r')"
[ "${STAGING_LEFT}" = "0" ] || { echo "FAIL: restore.sh left ${STAGING_LEFT} staging database(s)" >&2; exit 1; }
echo "ok: restore.sh restored ${RESTORED_TABLES} tables and ${RESTORED_MIGRATIONS} migrations"

step "Content verification of the restored database (scopes, amounts, links, secrets)"
RESTORED_URL="postgresql://dashboard:dashboard@127.0.0.1:${PORT}/${RESTORED_DB}?schema=public"
DATABASE_URL="${RESTORED_URL}" npx tsx prisma/backup-fixture.ts verify

step "Restore confirmation and pre-restore safety backup"
if DB_CONTAINER="${SOURCE}" POSTGRES_USER=dashboard \
  ./infra/backups/restore.sh "${DUMP}" "${RESTORED_DB}" > "${WORK}/restore-unconfirmed.txt" 2>&1; then
  echo "FAIL: restore.sh accepted a target without confirmation" >&2
  exit 1
fi
grep -q "RESTORE_CONFIRM_TARGET" "${WORK}/restore-unconfirmed.txt" || { echo "FAIL: unconfirmed restore failed for an unexpected reason" >&2; cat "${WORK}/restore-unconfirmed.txt" >&2; exit 1; }
SENTINEL="$(count_in_restored "SELECT count(*) FROM \"Transaction\" WHERE id = 'fixture-tx-private' AND scope = 'PRIVATE' AND \"amount\" = -123.45")"
[ "${SENTINEL}" = "1" ] || { echo "FAIL: unconfirmed restore touched the target" >&2; exit 1; }
DB_CONTAINER="${SOURCE}" POSTGRES_USER=dashboard \
RESTORE_CONFIRM_TARGET="${RESTORED_DB}" RESTORE_SAFETY_DIR="${WORK}/safety" \
  ./infra/backups/restore.sh "${DUMP}" "${RESTORED_DB}" > /dev/null
SAFETY_DUMP="$(ls "${WORK}"/safety/"${RESTORED_DB}"-pre-restore-*.dump 2>/dev/null | head -1)"
[ -n "${SAFETY_DUMP}" ] && [ -f "${SAFETY_DUMP}.sha256" ] || { echo "FAIL: restore.sh wrote no pre-restore safety backup" >&2; exit 1; }
[ "$(cut -d' ' -f1 < "${SAFETY_DUMP}.sha256")" = "$(sha256 "${SAFETY_DUMP}")" ] || { echo "FAIL: safety backup checksum does not match" >&2; exit 1; }
echo "ok: restore.sh requires confirmation and dumps the existing target first"

step "Failure path: truncated archive, original checksum"
SIZE="$(wc -c < "${DUMP}" | tr -d ' ')"
CORRUPT="${WORK}/dashboard-truncated.dump"
head -c $((SIZE / 2)) "${DUMP}" > "${CORRUPT}"
cp "${DUMP}.sha256" "${CORRUPT}.sha256"
expect_failure "a truncated archive" "${CORRUPT}" "checksum mismatch"

step "Failure path: truncated archive with a recomputed checksum"
RESTAMPED="${WORK}/dashboard-restamped.dump"
cp "${CORRUPT}" "${RESTAMPED}"
if command -v sha256sum > /dev/null 2>&1; then
  sha256sum "${RESTAMPED}" > "${RESTAMPED}.sha256"
else
  shasum -a 256 "${RESTAMPED}" > "${RESTAMPED}.sha256"
fi
expect_failure "a corrupt archive with a valid checksum" "${RESTAMPED}" "pg_restore failed"

step "Failure paths: restore.sh rejects corrupt archives without touching the target"
expect_restore_failure() {
  # $1 label, $2 dump, $3 expected message fragment
  if DB_CONTAINER="${SOURCE}" POSTGRES_USER=dashboard \
    RESTORE_CONFIRM_TARGET="${RESTORED_DB}" RESTORE_SAFETY_DIR="${WORK}/safety" \
    ./infra/backups/restore.sh "$2" "${RESTORED_DB}" > "${WORK}/restore-out.txt" 2>&1; then
    echo "FAIL: restore.sh accepted $1" >&2
    exit 1
  fi
  grep -q "$3" "${WORK}/restore-out.txt" || { echo "FAIL: $1 failed for an unexpected reason:" >&2; cat "${WORK}/restore-out.txt" >&2; exit 1; }
  SENTINEL="$(count_in_restored "SELECT count(*) FROM \"Transaction\" WHERE id = 'fixture-tx-private' AND scope = 'PRIVATE' AND \"amount\" = -123.45")"
  [ "${SENTINEL}" = "1" ] || { echo "FAIL: $1 modified the target database" >&2; exit 1; }
  STAGING_LEFT="$(docker exec "${SOURCE}" psql -U dashboard -d postgres -tA -c "SELECT count(*) FROM pg_database WHERE datname LIKE 'restore_staging_%'" | tr -d '\r')"
  [ "${STAGING_LEFT}" = "0" ] || { echo "FAIL: $1 left ${STAGING_LEFT} staging database(s)" >&2; exit 1; }
  echo "ok: $1 rejected by restore.sh without touching the target ($3)"
}

# Truncated archive with the original checksum: refused before any database change.
expect_restore_failure "a truncated archive with a mismatched checksum" "${CORRUPT}" "Checksum mismatch"

# No checksum sidecar: refused (backup.sh always writes one).
NO_SUM="${WORK}/dashboard-no-checksum.dump"
cp "${DUMP}" "${NO_SUM}"
expect_restore_failure "an archive without a checksum file" "${NO_SUM}" "Checksum file not found"

# Valid checksum over a corrupt archive: staging restore fails, target untouched.
expect_restore_failure "a corrupt archive with a valid checksum" "${RESTAMPED}" "Restore failed"

echo
echo "Backup cycle test passed."
