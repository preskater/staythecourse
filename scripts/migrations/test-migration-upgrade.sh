#!/bin/sh
# Rehearse upgrading a database that predates M19 (M19-08).
#
# Usage (from the repository root, after `npm ci` and `npm run db:generate`):
#   ./scripts/migrations/test-migration-upgrade.sh
#
# 1. Starts a throwaway PostgreSQL container (tmpfs, random host port).
# 2. Applies only the committed migrations up to the last pre-M19 one
#    (20261214130000_add_cash_alert_kinds), seeds the fictitious owner and writes
#    representative rows through `prisma/migration-upgrade-fixture.ts seed`.
# 3. Applies the current migrations with `prisma migrate deploy`.
# 4. Asserts the fixture rows and module selection are unchanged, the M19 tables
#    exist and stay empty, the migration set is idempotent, and `prisma migrate diff`
#    reports no drift between the database and `prisma/schema.prisma`.
# Everything is removed at the end. No real .env value or data is used.
#
# Without Docker the test is skipped locally, but fails in CI (CI=true).

set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$ROOT"

# Last migration written before M19. A future baseline bump updates this constant
# only on purpose; every migration after it must survive the upgrade.
BASELINE_LAST="20261214130000_add_cash_alert_kinds"
IMAGE="${POSTGRES_IMAGE:-$(sed -n 's/^ *image: *\(postgres:[^ ]*\).*/\1/p' compose.yaml | head -1)}"
[ -n "${IMAGE}" ] || { echo "No postgres image found in compose.yaml: set POSTGRES_IMAGE." >&2; exit 1; }
CONTAINER="presk-o-migration-upgrade-$$"
WORK="$(mktemp -d)"

cleanup() {
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  rm -rf "${WORK}"
}
trap cleanup EXIT INT TERM

if ! docker info >/dev/null 2>&1; then
  if [ "${CI:-}" = "true" ]; then
    echo "FAIL: Docker is required for the migration upgrade rehearsal in CI." >&2
    exit 1
  fi
  echo "SKIPPED: Docker is not available. See docs/operations/migrations.md for the manual procedure."
  exit 0
fi

step() { echo; echo "== $1"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

step "Throwaway PostgreSQL (${IMAGE})"
docker run -d --rm --name "${CONTAINER}" --tmpfs /var/lib/postgresql -p 127.0.0.1::5432 \
  -e POSTGRES_USER=dashboard -e POSTGRES_PASSWORD=dashboard -e POSTGRES_DB=dashboard \
  "${IMAGE}" >/dev/null
TRIES=0
until docker exec "${CONTAINER}" pg_isready -h 127.0.0.1 -U dashboard -d dashboard >/dev/null 2>&1; do
  TRIES=$((TRIES + 1))
  [ "${TRIES}" -lt 60 ] || fail "throwaway database not ready"
  sleep 1
done
PORT="$(docker port "${CONTAINER}" 5432/tcp | head -1 | sed 's/.*://')"

# Fictitious values only, scoped to this command: no real .env is read for them.
export DATABASE_URL="postgresql://dashboard:dashboard@127.0.0.1:${PORT}/dashboard?schema=public"
export AUTH_SECRET="migration-upgrade-fictitious-secret-0123456789"
export INTEGRATION_ENCRYPTION_KEY="bWlncmF0aW9uLXVwZ3JhZGUtdGVzdC1maWN0aXRpb3VzLWtleQ=="
export SEED_OWNER_EMAIL="owner@example.test"
export SEED_OWNER_PASSWORD="Fictitious-Password-2026"
export SEED_OWNER_NAME="Proprietaire fictif"
export SEED_OWNER_FORCE_PASSWORD=false
export SEED_WORKSPACE_MODULES="budget,real-estate,development"
export SEED_QUOTE_DEMO=false

step "Baseline schema (migrations up to ${BASELINE_LAST})"
BASELINE="${WORK}/baseline"
mkdir -p "${BASELINE}/migrations"
cp prisma/schema.prisma "${BASELINE}/schema.prisma"
cp prisma/migrations/migration_lock.toml "${BASELINE}/migrations/"
COPIED=0
for dir in prisma/migrations/*/; do
  name="$(basename "${dir}")"
  if awk -v n="${name}" -v last="${BASELINE_LAST}" 'BEGIN { exit !(n <= last) }'; then
    cp -R "${dir}" "${BASELINE}/migrations/${name}"
    COPIED=$((COPIED + 1))
  fi
done
[ "${COPIED}" -gt 0 ] || fail "no baseline migrations found up to ${BASELINE_LAST}"
cat > "${BASELINE}/prisma.config.ts" <<EOF
export default {
  schema: "${BASELINE}/schema.prisma",
  migrations: { path: "${BASELINE}/migrations" },
  datasource: { url: process.env["DATABASE_URL"] },
};
EOF
./node_modules/.bin/prisma migrate deploy --config "${BASELINE}/prisma.config.ts" > "${WORK}/baseline.log" 2>&1 \
  || { cat "${WORK}/baseline.log" >&2; fail "baseline migrations did not apply"; }
echo "ok: ${COPIED} baseline migrations applied"

step "Seed fictitious baseline data"
./node_modules/.bin/tsx prisma/seed.ts > "${WORK}/seed.log" 2>&1 \
  || { cat "${WORK}/seed.log" >&2; fail "baseline seed failed"; }
./node_modules/.bin/tsx prisma/migration-upgrade-fixture.ts seed

migration_count() {
  docker exec "${CONTAINER}" psql --username=dashboard --dbname=dashboard -tA \
    -c "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL;" | tr -d '[:space:]'
}
BASELINE_COUNT="$(migration_count)"
[ "${BASELINE_COUNT}" = "${COPIED}" ] || fail "expected ${COPIED} baseline migrations recorded, found ${BASELINE_COUNT}"

step "Deploy current migrations over existing data"
./node_modules/.bin/prisma migrate deploy > "${WORK}/upgrade.log" 2>&1 \
  || { cat "${WORK}/upgrade.log" >&2; fail "current migrations did not apply over baseline data"; }
UPGRADED_COUNT="$(migration_count)"
[ "${UPGRADED_COUNT}" -gt "${BASELINE_COUNT}" ] \
  || fail "no new migration was applied (${BASELINE_COUNT} -> ${UPGRADED_COUNT})"
echo "ok: migrations applied over existing data (${BASELINE_COUNT} -> ${UPGRADED_COUNT})"

step "Verify preserved data, module selection and new tables"
./node_modules/.bin/tsx prisma/migration-upgrade-fixture.ts verify
./node_modules/.bin/tsx prisma/verify-seed.ts

step "Re-running deploy adds nothing"
./node_modules/.bin/prisma migrate deploy > "${WORK}/redeploy.log" 2>&1 \
  || { cat "${WORK}/redeploy.log" >&2; fail "second migrate deploy failed"; }
[ "$(migration_count)" = "${UPGRADED_COUNT}" ] || fail "second migrate deploy changed the migration count"
echo "ok: deploy is idempotent"

step "Schema drift check"
set +e
./node_modules/.bin/prisma migrate diff --from-config-datasource \
  --to-schema prisma/schema.prisma --script --exit-code > "${WORK}/diff.sql" 2> "${WORK}/diff.err"
DIFF_STATUS=$?
set -e
if [ "${DIFF_STATUS}" -ne 0 ]; then
  cat "${WORK}/diff.err" >&2
  cat "${WORK}/diff.sql" >&2
  fail "database schema drifts from prisma/schema.prisma (exit ${DIFF_STATUS})"
fi
echo "ok: migrated database matches prisma/schema.prisma"

echo
echo "Migration upgrade rehearsal OK."
