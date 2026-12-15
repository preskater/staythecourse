# Bank connections (finAPI)

Read-only account information (AIS) through finAPI Access and hosted Web Form 2.0.
The application never receives bank credentials, TANs or SCA challenges, and never
writes to a bank.

**Status:** the connection lifecycle (M20-02), account mapping (M20-03), idempotent
transaction import (M20-04) and the manual/scheduled triggers with finAPI limits
(M20-05) exist. The final hardening (M20-06) is not shipped yet.

## Prerequisites

- A finAPI Access contract with Web Form 2.0 and sandbox/live client credentials.
- A public HTTPS callback URL (`FINAPI_REDIRECT_URL`); finAPI calls it server-side, so
  `localhost` works only through a tunnel. See
  [the integration note](../architecture/finapi-bank-sync.md#local-development-callback).
- `AUTH_URL` set to the HTTPS origin the owner actually browses **when the hosted form
  redirects**: the browser returns to `AUTH_URL + /api/bank/return`, and finAPI refuses
  an HTTP redirect. In callback-only mode (`FINAPI_WEB_FORM_REDIRECT=false`) the
  browser return is unused, so `AUTH_URL` may remain `http://localhost:3000`.

## Configuration

| Variable | Role |
| --- | --- |
| `FINAPI_CLIENT_ID`, `FINAPI_CLIENT_SECRET` | Default/app client used for the client token and user creation. |
| `FINAPI_BASE_URL` | Access API origin, HTTPS only (`https://sandbox.finapi.io` or `https://live.finapi.io`). |
| `FINAPI_WEB_FORM_BASE_URL` | Hosted form origin. Optional for the two known finAPI hosts (derived), required for a proxy or custom host. |
| `FINAPI_REDIRECT_URL` | Public server-to-server callback, without query or fragment. The state is appended per attempt. |
| `FINAPI_WEB_FORM_REDIRECT` | `false` when the mandator license is `UNLICENSED` and refuses `redirectUrl`; the form finalises through the callback only and the owner returns manually. Default `true`. |
| `AUTH_URL` | HTTPS origin used to build the browser return URL. |

Leave every `FINAPI_*` variable unset to disable the feature: no bank action is exposed
and the application starts normally. A partial set is an operator error and is refused
on first use; the owner sees "not configured".

The data decryption key (DDK) finAPI provides at sign-up is **not** used by this
read-only flow. Keep it in the secret store for later password-change or push features;
never commit it.

## Lifecycle

### 1. Start a connection

`startBankConnectionAction` (budget module, write permission):

1. reads the selected bank from finAPI (client token);
2. creates an application-managed finAPI **user identity** with a random username and
   password;
3. creates a hosted import form with `callbacks.finalised` and a browser `redirectUrl`;
4. stores the credentials encrypted (`INTEGRATION_ENCRYPTION_KEY`) on a local `PENDING`
   `BankConnection`, and a single-use `BankAuthorizationState` bound to the session,
   user, workspace and connection.

The owner is redirected to finAPI's hosted form. The application never sees what the
owner types there.

### 2. Finalise

Two paths resolve the same attempt:

- **Server callback** `POST /api/bank/callback?state=…`: finAPI posts
  `{ webFormId, status, bankConnectionId?, errorCode? }`. There is no browser session;
  the unguessable state and the matching `webFormId` are the authentication. The
  answer is always an empty `204`.
- **Browser return** `GET /api/bank/return?state=…`: requires a session, consumes the
  state atomically, resolves the form through finAPI and redirects to a fixed path
  (`/budget` until M20-03 moves it to `/budget/bank`). A `returnTo` parameter is
  ignored. This route is used only when the form carried a `redirectUrl`; with an
  `UNLICENSED` license (`FINAPI_WEB_FORM_REDIRECT=false`) the callback is the only
  finalisation path and the owner returns to the application manually.

On `COMPLETED`, the connection is read from finAPI, the external identifier and status
are stored, and the local status becomes `CONNECTED` (or `REAUTH_REQUIRED`/`ERROR` when
finAPI says so). On `EXPIRED`/`ABORTED`/`COMPLETED_WITH_ERROR`, an existing connection
goes to `REAUTH_REQUIRED`; a first attempt goes to `ERROR`. Both paths are idempotent.

The state expires after **30 minutes**. A form completed later is ignored; the
connection stays `PENDING` and the owner must start again (M20-03 will surface this).

### 3. Reauthorise

`reauthorizeBankConnectionAction` creates a hosted **update** form for a connection in
`REAUTH_REQUIRED` or `ERROR`, reusing the stored finAPI identity. It does not create a
second local connection. If the identity cannot be decrypted, the connection cannot be
reauthorised: disconnect and connect the bank again.

### 4. Map accounts

`/budget/bank` lists each connection with its state and, for a connected bank, the
external accounts read with the user token. The full IBAN is masked to its last four
characters before leaving the server; only the masked value is stored.

Link an external account to an existing internal account or create one:

- the internal account must belong to the workspace, be active and have the same
  currency; a mismatch is refused, never converted;
- a new account takes the external currency and the owner-confirmed name, with the
  finAPI type as a suggestion;
- one internal account has at most one bank source, and an external account is mapped
  once per connection.

Unmapping deletes the link only; the internal account and its imported transactions
stay. The page distinguishes: « Connexion bancaire non configurée », « Non connectée »,
« Autorisation en cours », « Connectée, jamais synchronisée », « Synchronisée »,
« Réautorisation requise », « Échec de synchronisation », « Déconnectée ». A connected
but never-synchronised bank is never shown as "0 imported".

### 5. Synchronise

The import is insert-only and bounded:

- only booked transactions are imported; pending ones are counted as `skippedPending`;
- the booking date is the operation date, never the run date;
- an external reference already present is never updated; a changed amount, date or
  label is counted as a discrepancy (`changed`) and the local row stays as it is;
- a manual or CSV row with the same operation date, normalised label and amount is
  skipped (the CSV duplicate identity, bounded by `IMPORT_SCAN_LIMIT`);
- a locally deleted or retention-purged imported row is remembered in
  `BankIgnoredTransaction` and never re-imported;
- a concurrent run on the same connection returns `SKIPPED_RUNNING`; a crashed run can
  be taken over after 10 minutes;
- counters (`fetched`, `created`, `skippedDuplicates`, `skippedPending`,
  `skippedIgnored`, `rejected`, `failed`, `changed`, `duplicateScanTruncated`) are stored
  on the connection in `lastRunCounters`, never a label or an amount;
- `lastSyncedAt` advances only when every mapped account succeeded. The next run asks
  from `lastSyncedAt - 7 days` by import date.

Known limitation: a transfer between two linked accounts arrives as two booked rows and
is counted as an income and an expense. The monthly balance stays correct, but
income/expense totals overstate transfer volume until the two rows are linked manually.

#### Manual refresh

The « Synchroniser » button on `/budget/bank` is available for `CONNECTED` connections.
It applies a **60-second cooldown** per connection and shares the finAPI cap of **four
provider updates per connection per UTC day**. The page reports the outcome and shows
the counters of the last run. A connection waiting for reauthorisation cannot be
synchronised: « Réautoriser » comes first.

#### Scheduled job

`npm run bank:sync` (entry point: `src/jobs/bank-sync.ts`) runs one bounded pass:

- at most 100 eligible connections, one at a time;
- only `CONNECTED` connections not already attempted today (UTC); a manual refresh
  today therefore skips the scheduled pass for that connection;
- the same four-per-day cap and reauth stop as a manual run;
- a JSON summary of statuses and counters only — no label, IBAN or secret.

Wire it to cron at most once a day, for example:

```cron
15 6 * * * cd /srv/staythecourse && /usr/bin/npm run bank:sync >> /var/log/staythecourse-bank-sync.log 2>&1
```

Or a systemd timer (adjust paths and user):

```ini
# /etc/systemd/system/staythecourse-bank-sync.service
[Unit]
Description=staythecourse bank synchronisation
[Service]
Type=oneshot
User=staythecourse
WorkingDirectory=/srv/staythecourse
EnvironmentFile=/srv/staythecourse/.env
ExecStart=/usr/bin/npm run bank:sync

# /etc/systemd/system/staythecourse-bank-sync.timer
[Unit]
Description=Daily staythecourse bank synchronisation
[Timer]
OnCalendar=*-*-* 06:15:00
Persistent=true
[Install]
WantedBy=timers.target
```

`systemctl enable --now staythecourse-bank-sync.timer`. The command is idempotent and
safe to re-run; the web process never starts a loop.

### 6. Disconnect

`disconnectBankConnectionAction` revokes the connection at finAPI, deletes the stored
identity and marks the row `DISCONNECTED`. Imported transactions are local records and
are never deleted by a disconnect (they are not attached to the connection row).

If the revocation call fails, the identity is **kept** and the connection is marked
`ERROR`, so the owner can retry. If the call reports `NOT_FOUND`, the connection is
considered already revoked. As a last resort, revoke it in the finAPI dashboard.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| "Connexion bancaire non configurée" | `FINAPI_*` variables are absent or partial; the server log names the error type only. |
| Start fails with `HTTP 400` and finAPI says `redirectUrl must match https` | `AUTH_URL` is HTTP while `FINAPI_WEB_FORM_REDIRECT` is true; use the HTTPS tunnel origin and browse through it, or switch to callback-only mode. |
| Start fails with `HTTP 422 INVALID_REDIRECT_URL` | The mandator license is `UNLICENSED`; set `FINAPI_WEB_FORM_REDIRECT=false` and ask finAPI onboarding for a licensed flow. |
| Callback does nothing (always 204) | State older than 30 minutes, callback URL changed after the form was created, or `webFormId` mismatch. Check the finAPI dashboard for the form status. |
| Hosted form URL is unreachable | Sandbox and live credentials/hosts must not be mixed. |
| `REAUTH_REQUIRED` | Consent expired or the bank asked for a new SCA: use reauthorise. |
| `ERROR` + `UNAUTHORIZED` | The finAPI user identity is refused: disconnect and reconnect. |
| Disconnect fails | Retry, or revoke in the finAPI dashboard; local credentials are kept until the revocation succeeds. |
| Tunnel callback returns 502 | The development server is not running, or the tunnel restarted and the URL changed. |

## Known limitations

- The 30-minute state TTL is shorter than some bank flows; a late completion is not
  recovered automatically.
- If the local write fails after the finAPI identity and form are created, an unused
  finAPI user may remain. Clean it in the finAPI dashboard.
- A duplicate start for the same bank can leave a `PENDING`/`ERROR` row; the first
  completed connection wins and the duplicate is marked `DUPLICATE_CONNECTION`.
- The scheduled job requires an external cron/systemd trigger; no unit is shipped.
- A transfer between two linked accounts imports as separate income and expense rows.
- A manual refresh is limited to one per minute and four provider updates per
  connection per UTC day.
- Mapping a connection is manual and per account; an unmapped account imports nothing.
- The connection page is `/budget/bank`; the display states, masking and mapping are
  M20-03, the import algorithm is M20-04, the manual/scheduled triggers are M20-05.

## Privacy and compliance

**Purpose.** Read-only account information (AIS) so the owner can see, categorise and
reconcile their own budget. No payment initiation, no accounting or tax advice, no
profiling, no sharing with third parties.

**Data categories stored.**

| Table | Content |
| --- | --- |
| `BankConnection` | finAPI external connection id, bank display name, status, authorisation expiry, last sync/attempt, run counters. |
| `BankIdentity` | The application-managed finAPI user identity, encrypted with `INTEGRATION_ENCRYPTION_KEY`; never returned. |
| `BankAccountLink` | External account id, masked IBAN (last four characters), currency, internal account id. |
| `Transaction` | Ordinary budget rows: operation date, signed amount, currency, label built from counterparty and purpose, external reference. |
| `BankIgnoredTransaction` | External reference of a locally deleted or retention-purged imported row, and a safe reason. |

Not stored: full IBAN, BIC, account-holder identity, statements, attachments, raw finAPI
payloads, bank credentials, TANs or SCA challenges. Logs, audit metadata, errors and
client bundles carry no secret, full identifier, label or amount.

**Processors.** finAPI GmbH as the AIS provider (hosted consent and bank connectivity)
and the operator of the application host/database. The finAPI data-processing terms,
retention and sub-processors must be confirmed with finAPI onboarding; this repository
does not invent them.

**Consent and duration.** Authorisation happens on finAPI's hosted Web Form; the
application never hosts the bank form. Consent duration is bank-dependent (often around
90 days, sometimes shorter); the state is derived from finAPI responses, not a local
timer. `REAUTH_REQUIRED` stops synchronisation until the owner reauthorises.

**Revocation.** « Déconnecter » calls finAPI's deletion endpoint, clears the encrypted
identity and marks the connection `DISCONNECTED`; imported transactions are kept. If
revocation fails, the identity is kept for a retry. On decommissioning, revoke the
connection in the finAPI dashboard too. The local bank tables can be dropped without
touching `Account` or `Transaction` (rollback below).

**Retention, export and deletion.** Imported transactions follow the existing budget
export, deletion and retention rules; disconnecting never deletes them implicitly.
Deleting an imported row writes a tombstone and it is not reimported. Audit rows are kept
365 days and contain counts/statuses only. The CSV import/export remains the fallback
when finAPI is unavailable or unlicensed.

**Limits and known depth.** Four provider updates per connection per UTC day; a manual
refresh has a 60-second cooldown; the first import covers what the bank/finAPI returns
(no 365-day guarantee); a transfer between two linked accounts imports as separate
income and expense rows.

## Security and operations

- Every page and action starts from `requireUser`/`requireModule`; a personal workspace
  is owner-only. The server webhook has no session (it is authenticated by the
  unguessable state and the matching `webFormId`); the browser return requires a
  session. Hiding a control is never the boundary.
- **Client-secret rotation:** update `FINAPI_CLIENT_SECRET` in the secret store and
  recreate the application. No local data is lost; the encrypted identities do not
  depend on this secret. See [Token and secret rotation](./token-rotation.md).
- **Encryption-key rotation:** rotating `INTEGRATION_ENCRYPTION_KEY` makes the bank
  identities unreadable; disconnect and reconnect each bank (imported rows stay).
- **Backups:** the whole-database dump includes the five bank tables; restore alongside
  the encryption key. See [Backup and restore](./backup-restore.md).
- **Hosting:** keep PostgreSQL off the public internet, serve the application over
  HTTPS, and keep encrypted off-host backups.
- **Revocation at the provider:** on decommissioning, revoke the connection and the
  client in the finAPI dashboard, then drop the local bank tables if desired.

### Rollback

The four migrations are additive:
`20261125120000_add_bank_connections`, `20261130120000_add_bank_account_links`,
`20261130150000_add_bank_sync`, `20261130180000_add_bank_sync_limits`. Imported
`Transaction` rows are untouched by a rollback. Take a backup first, then:

```sql
BEGIN;
DROP TABLE IF EXISTS "BankIgnoredTransaction";
DROP TABLE IF EXISTS "BankAccountLink";
DROP TABLE IF EXISTS "BankAuthorizationState";
DROP TABLE IF EXISTS "BankIdentity";
DROP TABLE IF EXISTS "BankConnection";
DROP TYPE IF EXISTS "BankAuthorizationAction";
DROP TYPE IF EXISTS "BankConnectionStatus";
COMMIT;
```

The migration entries in `_prisma_migrations` must be removed too if the same database
later runs `prisma migrate deploy` against an older checkout.

### Real-account validation

The **real small-account validation** required by M20-06 is **pending**: the available
finAPI mandator is `UNLICENSED` and the trial has no production bank. Until a licensed
production credential and a real account are available, the feature is validated only
against the sandbox test bank. Do not present it as real-bank validated.

## Verification

- `npx vitest run src/modules/bank src/app/api/bank 'src/app/(app)/budget/bank-actions.test.ts'`
- With sandbox credentials: start a flow, complete the hosted form, confirm the row is
  `CONNECTED` and that no secret appears in the audit trail or logs.
- `npm run db:deploy` on a scratch database must apply the additive migration; the
  rollback drops `BankConnection`, `BankIdentity` and `BankAuthorizationState` without
  touching existing tables.

### Sandbox validation (2026-11-30)

Validated end to end on the **finAPI Demobank** (`bankId 281022`, user `cschneider`,
TAN `123456`) in callback-only mode:

- the export/start flow created the finAPI user, the hosted form and a local `PENDING`
  connection;
- finAPI sent `callbacks.finalised` as `COMPLETED_WITH_ERROR` while the form was still
  finalising; the callback re-read the form, which had become `COMPLETED` with
  `payload.bankConnectionId`, and the connection became `CONNECTED`;
- the audit trail recorded `bank.connect` `SUCCESS` with status and phase only;
- the external account was read with a masked identifier (`•••• 4435`), then mapped to a
  new internal account; `bank.link_account` recorded `SUCCESS` with mode and status only;
- two consecutive imports created 1 188 booked sandbox rows and then 0, with the second
  run counting the same 1 188 as duplicates; `lastSyncedAt` advanced and
  `lastRunCounters` was persisted;
- a manual refresh succeeded and an immediate second manual refresh returned
  `REFRESH_COOLDOWN`;
- `npm run bank:sync` ran the scheduled pass and then returned `[]` on a second call
  the same day, proving the daily cadence;
- `bank.sync` audit entries carried the trigger and counts only.

## Deployment order

1. Back up the database.
2. Run `npm run db:deploy`.
3. Set the `FINAPI_*` secrets and `AUTH_URL` in the deployment environment.
4. Deploy the application.
5. Enable the scheduler (`npm run bank:sync` via cron/systemd), at most once a day.
6. Validate with the smoke procedure above, then watch the first scheduled run.

Some sandbox banks are not usable for this flow: `GAD Test` (`10081`) rejects `demo`
as an alias (`FGW 9800`). Use the documented test banks in the operator script instead.
