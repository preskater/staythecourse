#!/bin/sh
# End-to-end profitability scenario (M19-05) on a throwaway stack.
#
# Usage (from the repository root, after `npm ci`):
#   ./scripts/e2e/test-profitability-scenario.sh
#
# Starts an ephemeral PostgreSQL container (tmpfs, random host port), applies the real
# migrations, seeds a fictitious owner and the demonstration workspace modules, builds
# the application, starts the real Next server on an ephemeral port, then runs
# `scripts/e2e/profitability-scenario.ts` against the real database and HTTP routes.
# Provider transport is mocked in the scenario (no network); every value is fictitious.
# The server log is scanned for secrets before the stack is removed.
#
# Without Docker the test is skipped locally but fails in CI (CI=true).

set -eu

IMAGE="${POSTGRES_IMAGE:-$(sed -n 's/^ *image: *\(postgres:[^ ]*\).*/\1/p' compose.yaml | head -1)}"
[ -n "${IMAGE}" ] || { echo "No postgres image found in compose.yaml: set POSTGRES_IMAGE." >&2; exit 1; }
CONTAINER="presk-o-profitability-e2e-$$"
WORK="$(mktemp -d)"
SERVER_PID=""

cleanup() {
  if [ -n "${SERVER_PID}" ]; then
    kill "${SERVER_PID}" >/dev/null 2>&1 || true
    wait "${SERVER_PID}" >/dev/null 2>&1 || true
  fi
  docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true
  rm -rf "${WORK}"
}
trap cleanup EXIT INT TERM

if ! docker info >/dev/null 2>&1; then
  if [ "${CI:-}" = "true" ]; then
    echo "FAIL: Docker is required for the profitability scenario in CI." >&2
    exit 1
  fi
  echo "SKIPPED: Docker is not available. Start a throwaway database and run the scenario manually (docs/operations/smoke-verification.md)."
  exit 0
fi

run_logged() {
  # $1 log file, remaining args: command
  LOG="$1"
  shift
  if ! "$@" > "${LOG}" 2>&1; then
    echo "Command failed: $*" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

echo "== Throwaway PostgreSQL (${IMAGE})"
docker run -d --rm --name "${CONTAINER}" --tmpfs /var/lib/postgresql -p 127.0.0.1::5432 \
  -e POSTGRES_USER=dashboard -e POSTGRES_PASSWORD=dashboard -e POSTGRES_DB=dashboard \
  "${IMAGE}" >/dev/null
TRIES=0
until docker exec "${CONTAINER}" pg_isready -h 127.0.0.1 -U dashboard -d dashboard >/dev/null 2>&1; do
  TRIES=$((TRIES + 1))
  [ "${TRIES}" -lt 60 ] || { echo "FAIL: throwaway database not ready" >&2; exit 1; }
  sleep 1
done
DB_PORT="$(docker port "${CONTAINER}" 5432/tcp | head -1 | sed 's/.*://')"
APP_PORT="$(node -e 'const net=require("node:net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();})')"

# Fictitious values only, exported for this command: no real .env is read for them.
export DATABASE_URL="postgresql://dashboard:dashboard@127.0.0.1:${DB_PORT}/dashboard?schema=public"
export AUTH_SECRET="e2e-only-fictitious-secret-0123456789"
export INTEGRATION_ENCRYPTION_KEY="c21va2Utb25seS1maWN0aXRpb3VzLWtleS0zMi1ieXQ="
export AUTH_TRUST_HOST=true
export AUTH_URL="http://127.0.0.1:${APP_PORT}"
export NEXT_PUBLIC_DEFAULT_CURRENCY=EUR
export NEXT_PUBLIC_DEFAULT_TIME_ZONE=Europe/Paris
export SEED_OWNER_EMAIL="owner@example.test"
export SEED_OWNER_PASSWORD="Fictitious-Password-2026"
export SEED_OWNER_NAME="Proprietaire fictif"
export SEED_OWNER_FORCE_PASSWORD=false
export SEED_WORKSPACE_MODULES="budget,development,ai-costs,micro-business"

echo "== Migrations and seed"
run_logged "${WORK}/migrate.log" ./node_modules/.bin/prisma migrate deploy
run_logged "${WORK}/seed.log" ./node_modules/.bin/tsx prisma/seed.ts

echo "== Build and start the application on 127.0.0.1:${APP_PORT}"
if [ "${E2E_SKIP_BUILD:-false}" != "true" ]; then
  run_logged "${WORK}/build.log" ./node_modules/.bin/next build
fi
[ -f .next/BUILD_ID ] || { echo "FAIL: no build found (.next/BUILD_ID); run npm run build or unset E2E_SKIP_BUILD." >&2; exit 1; }

PORT="${APP_PORT}" HOSTNAME=127.0.0.1 ./node_modules/.bin/next start > "${WORK}/server.log" 2>&1 &
SERVER_PID=$!
READY=0
for _ in $(seq 1 60); do
  if curl -sf -o /dev/null "http://127.0.0.1:${APP_PORT}/login"; then
    READY=1
    break
  fi
  sleep 1
done
if [ "${READY}" != "1" ]; then
  echo "FAIL: the application did not start" >&2
  tail -50 "${WORK}/server.log" >&2 || true
  exit 1
fi

echo "== Profitability scenario"
if ! E2E_BASE_URL="http://127.0.0.1:${APP_PORT}" E2E_SERVER_LOG="${WORK}/server.log" \
  ./node_modules/.bin/tsx scripts/e2e/profitability-scenario.ts; then
  echo "Scenario failed; last server log lines:" >&2
  tail -50 "${WORK}/server.log" >&2 || true
  exit 1
fi

echo
echo "Profitability end-to-end scenario passed."
