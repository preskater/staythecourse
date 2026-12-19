# Production diagnostics

Read what the application itself reports about its health, then go to the runbook that
fixes it. The **Diagnostic** page has two tabs: **Système** (`/diagnostics`, SO-03) and
**Connecteurs** (`/diagnostics/connectors`, M19-03). Both are linked from **Compte** as
**Diagnostic du système**.

## Access and safety

- Both tabs require the owner session (`requireUser()`), are rendered server-side and
  are never cached: the answer is about the system at that moment.
- There is no unauthenticated health endpoint. For liveness, probe the public
  `/login` page (and `/manifest.webmanifest`) with `curl`.
- No check returns a secret, a connection string, a token or a raw error message. It
  reports presence, validity, counts, names and dates. Screenshots still show provider
  instance hosts and connection state, so treat them as private.
- The Connecteurs tab only reads active modules, hides the bank family for a non-owner
  of a personal workspace, scopes every query to the workspace and selects no
  credential column. Stored errors are translated only when they match an allowlisted
  bare code shape; anything else is shown as a generic sentence.

## What each check means

| Check (French label) | Source | Status and threshold | Runbook when not OK |
| --- | --- | --- | --- |
| **Base de données** | `SELECT 1` bounded by 3 s | Error when the database does not answer | [Local setup](./local-setup.md) (local), host/container checks below |
| **Migrations** | Failed and unfinished rows in `_prisma_migrations`, compared with the migration folders copied into the image | Error on a failed or pending migration; warning when the folder is not visible | [Migration deployment](./migrations.md) |
| **Clé de chiffrement des jetons** | Presence and base64/32-byte validity of `INTEGRATION_ENCRYPTION_KEY` | Error when missing or invalid | [Token and secret rotation](./token-rotation.md) |
| **Secret de session** | Presence and minimum length of `AUTH_SECRET` | Error when missing or shorter than 32 characters | [Token and secret rotation](./token-rotation.md) |
| **Connexions GitHub / GitLab** | Connection status, last success, stored safe error | Warning for not connected, never synced or older than 7 days; error for a failed last attempt | [Failed synchronisation recovery](./failed-synchronisation.md) |
| **Dernière sauvegarde** | Newest `dashboard-<timestamp>.dump` **file name** under `BACKUP_DIR` and its small `.verification.json` sidecar (`status`, `checkedAt`); the dump is never opened | Error when none exists or the newest verification failed; warning when unverified/missing sidecar, older than 7 days, or the folder is not visible; OK when the newest verified dump is at most 7 days old | [Backup and restore](./backup-restore.md) |
| **Version** | `package.json` version, plus `APP_VERSION` when set | Informational | — |

The page shows the worst status of all checks in a banner: at least one error, or at
least one warning. A warning is not a failure; it says what to look at. The thresholds
live in `src/modules/diagnostics/checks.ts` (backup and sync age) and
`src/modules/integrations/domain.ts` (dashboard staleness). The Système tab is
read-only: it never repairs anything.

## Connector diagnostics (`/diagnostics/connectors`, M19-03)

Per connector family — GitHub/GitLab (module Développement), AI providers (module Coûts
IA) and bank finAPI (module Budget, owner only in a personal workspace) — the page shows
the state, permissions, quota and limit, stored read position, freshness and safe error,
with two gestures:

- **Relancer** calls the existing bounded flow with the signed-in actor:
  `synchroniseConnection` (existing `integration.sync` audit), `revalidateAiConnection`
  (`ai_connection.validate`) or `synchroniseBankConnection` with `trigger: "manual"`
  (`bank.sync`). Guards mirror the module pages: `write` permission, manager role for
  AI keys, bank owner-only in personal workspaces. Bank retries keep the 60-second
  cooldown and the four-updates-per-day cap; a skipped retry reports an allowlisted
  reason (cooldown, daily limit, no mapping, reauthorisation required...).
- **Reconnecter** (or **Réautoriser** for a bank in `REAUTH_REQUIRED`) links to the
  existing setup page (`/integrations`, `/ai-costs/connections`, `/budget/bank`), where
  replacing a credential is already audited (`integration.connect`,
  `ai_connection.connect`/`rotate`, `bank.reauthorize`).

| State | Meaning | Threshold / source |
| --- | --- | --- |
| **Jamais synchronisé** | Never synced (or validated for an AI key) | no successful timestamp |
| **À jour** | Fresh | integration < 24 h; AI validation < 7 days; bank < 48 h |
| **Données anciennes** | Stale | integration ≥ 24 h; AI validation ≥ 7 days; bank ≥ 48 h |
| **Synchronisation partielle** | A run or a bank sync left data unread | `SyncRun.partial` / bank `PARTIAL` |
| **Échec** | Last attempt failed (credential refused, network, unknown code...) | safe stored error |
| **Limité par le fournisseur** | Rate limit or bank daily cap reached | `RATE_LIMITED` code, or 4/4 bank updates today |
| **Réautorisation requise** | Bank consent expired or 401/451 | `BankConnection.status` |
| **Autorisation en cours** | Hosted form not finalised | `BankConnection.status = PENDING` |
| **Révoqué / Déconnecté** | Credential revoked or bank disconnected | `revokedAt` / `status` |

Quotas come from the latest GitHub Actions billing snapshot (used/included/paid minutes,
spending limit) or GitLab compute snapshot (used/purchased minutes, state) and from the
bank attempt counter (`X/4` today). No cursor is persisted by any connector: GitHub and
GitLab show the conditional-request cache summary (entries and last check), the bank
shows the re-read window (last success − 7 days, or from the start) and AI shows
« non suivi ». Nothing probes a provider when the page renders.

Two honest limits worth remembering:

- **The backup row reads the newest dump's verification result, not a fresh restore.**
  A verified file from today still came from an earlier `verify.sh` run; only running
  `./infra/backups/verify.sh` on the current dump proves it restores.
- **Connection status is the last stored result.** It does not probe the provider on
  page load. A token revoked a minute ago still reads `CONNECTED` until the next run.

## Triage

| What the page says | First thing to check | Then |
| --- | --- | --- |
| Database does not answer | `docker compose --profile full ps`, then `docker compose --profile full logs --tail=100 db` | `DATABASE_URL`, the `db` healthcheck, disk space. |
| A migration failed or is pending | `docker compose --profile full logs --tail=100 migrate` | [Migration deployment](./migrations.md). Do not start `app` against an outdated schema. |
| Encryption key missing or invalid | Presence of `INTEGRATION_ENCRYPTION_KEY` in the service environment | [Token and secret rotation](./token-rotation.md); stored tokens must be re-entered after a key change. |
| Session secret missing or too short | `AUTH_SECRET` in the service environment | Rotate it; every session will be signed out. |
| Connection in error, stale or never synced | `/integrations` run history and safe error code | [Failed synchronisation recovery](./failed-synchronisation.md). |
| No backup, verification failed or unverified, or older than 7 days | `ls -1t infra/backups/dashboard-*.dump \| head -1` on the host, then read its `.verification.json` | Take and verify one: [Backup and restore](./backup-restore.md). |
| Backup folder not visible | `BACKUP_DIR` and the read-only mount of `./infra/backups` in `compose.yaml` | Fix the mount; do not copy dumps into the image. |
| Version shows no build identifier | `APP_VERSION` was not set at deploy time | Optional; set it to the commit hash for support. |

## Commands behind the page

**Read-only.**

```sh
# Containers that should be up (proxy only with the local override present).
docker compose --profile full ps

# Application errors. The application never logs provider tokens, but logs can quote
# personal data: never paste a full log into a public issue.
docker compose --profile full logs --tail=100 app

# One-shot services: did the migration and the seed finish?
docker compose --profile full logs --tail=50 migrate seed

# Database reachable from inside the db container (local socket, no password).
docker compose exec -T db psql -U dashboard -d dashboard -c 'SELECT 1;'

# Migration state, using the image that owns the Prisma CLI.
docker compose --profile full run --rm migrate npx prisma migrate status

# Newest dumps and their verification results (on the host).
ls -1t infra/backups/dashboard-*.dump | head -1
cat infra/backups/dashboard-<timestamp>.verification.json

# Disk and volume usage, for the "database slow / write failed" case.
df -h .
docker system df -v

# Liveness and the origin the browser must use.
ORIGIN='https://dashboard.example.test'
curl -s -o /dev/null -w '%{http_code}\n' "$ORIGIN/login"
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' "$ORIGIN/dashboard"
```

Replace `dashboard` in the `psql` command when `POSTGRES_USER` / `POSTGRES_DB` differ:
the scripts do not read `.env`, and neither does this command.

## What the page cannot see

- Whether a dump restores, or whether an off-host copy exists.
- Whether the provider token still works between two runs; the Connecteurs tab shows
  the last stored result and offers an explicit retry, it never probes on render.
- Where a pagination cursor stands: no connector persists one, and the Stripe billing
  connector has no connection UI and is absent from the page.
- Host health: memory, disk, CPU, TLS certificate expiry, proxy configuration.
- Whether a scheduler is installed: `infra/backups/systemd/` and the cron example
  ship, but nothing installs or enables them.
- Request-level latency or errors; use the proxy and application logs for those.

## Routine

| Moment | Check |
| --- | --- |
| After every deploy | `/diagnostics` after signing in; database, migrations, keys and version must be OK |
| After a migration | Migrations OK, no pending, one data page opens |
| Weekly, or on a schedule | Newest backup verified by diagnostics (`.verification.json`); restore rehearsal on a throwaway container |
| When a token is rotated | Connection synchronises; the page returns to OK |
| Before an incident report | Capture the page, the run history and the relevant logs; never a dump or a token |
