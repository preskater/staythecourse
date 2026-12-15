# finAPI bank synchronisation — contract and lifecycle

**Status: implementation complete through M20-06, with one acceptance item pending.**
Sandbox client credentials were validated on 2026-11-25 and the full hosted flow on
2026-11-30: the connection finalised `CONNECTED`, an external account was mapped, two
consecutive imports created 1 188 rows then 0 duplicates, and the manual/scheduled run
limits were exercised. The trial mandator is `UNLICENSED`; the callback-only mode below
is what was validated. **The real small-account validation required by M20-06 is
pending** production credentials and a licensed mandator; only the sandbox test bank has
been used.

**Sandbox license finding (2026-11-30):** the trial mandator is `UNLICENSED` and
finAPI answers `422 INVALID_REDIRECT_URL` when a `redirectUrl` is sent. The hosted form
itself is created (`201`) without it. Set `FINAPI_WEB_FORM_REDIRECT=false` for such a
license: the flow then finalises through the server callback only, and the owner returns
to the application manually. Ask onboarding for a licensed flow before relying on the
automatic browser return in production.

Transaction import (M20-04), the scheduler (M20-05) and the final hardening (M20-06)
are not shipped yet.

Scope: read-only account information (AIS). The application never receives bank
credentials, TANs or SCA challenges, never initiates a payment, and never writes to the
bank.

## Contract to confirm before production

- Access API entitlement and the sandbox/production credentials (done for sandbox).
- Web Form 2.0 availability in the contracted plan and the real callback configuration.
- Exact callback fields (`callbacks.finalised`, `callbacks.webFormRequired`) and their
  spelling in the contracted version.
- Supported banks, pricing, data-processing terms, retention and the revocation
  procedure.
- Production credential model and the PSD2/regulatory role (who is the licensed AISP).
- A license that permits `redirectUrl` (the trial is `UNLICENSED`): without it, use
  callback-only mode and the owner must return to the application manually.

## Flow as implemented

1. **Client authentication** — `POST {FINAPI_BASE_URL}/api/v2/oauth/token`,
   `application/x-www-form-urlencoded`, body
   `grant_type=client_credentials&client_id=…&client_secret=…`. The token is cached in
   memory until one minute before expiry. A 401 on a cached token is replayed once with
   a fresh one.
2. **User identity and token** — the application creates a finAPI user with a random
   username and password (`POST /api/v2/users`, client token), then obtains a user token
   with `grant_type=password`. The credentials are encrypted with
   `INTEGRATION_ENCRYPTION_KEY` and are never returned to the browser. They are deleted
   on disconnect.
3. **Hosted authorisation** — `POST {FINAPI_WEB_FORM_BASE_URL}/api/webForms/
   bankConnectionImport` with the **user token**, body `{ bank: { id },
   bankConnectionName, callbacks: { finalised }, redirectUrl? }`. finAPI answers `201`
   with `{ id, url, createdAt, expiresAt, type, status }`; the owner is sent to `url`.
   The application never hosts the bank form.
   - `redirectUrl` is sent only when `FINAPI_WEB_FORM_REDIRECT` is true (default). An
     `UNLICENSED` mandator refuses it with `422 INVALID_REDIRECT_URL`; set the flag to
     false and the form finalises through the callback only.
   - Reauthorisation uses `POST /api/webForms/bankConnectionUpdate` with
     `bankConnectionId`, `callbacks.finalised` and the same optional `redirectUrl`.
   - The sandbox host is `https://webform-sandbox.finapi.io`, the live host
     `https://webform-live.finapi.io`; `FINAPI_WEB_FORM_BASE_URL` overrides them.
4. **Finalisation** — an authorisation attempt is a `BankAuthorizationState`: an
   unguessable single-use token (32 random bytes, base64url), bound to the session,
   user, workspace and connection, valid for **30 minutes**, and carried in both URLs.
   - `POST /api/bank/callback?state=…` is finAPI's server-to-server notification
     (`callbacks.finalised`). It has no browser session: the state and the matching
     `webFormId` authenticate it. It always answers an empty `204`, so it reveals
     nothing about whether the state exists. A late or duplicate callback is
     idempotent; a callback after the 30-minute TTL is ignored.
   - `GET /api/bank/return?state=…` is the browser return, used only when the hosted
     form carried a `redirectUrl`. It requires a session, consumes the state atomically
     (a replay fails), resolves the form through finAPI and redirects to the fixed
     `BANK_RETURN_PATH` (`/budget` until M20-03). A `returnTo` parameter is ignored.
   - On `COMPLETED`, the connection is read from finAPI and the external identifier and
     status are stored. On `EXPIRED`/`ABORTED`/`COMPLETED_WITH_ERROR`, an existing
     connection becomes `REAUTH_REQUIRED`; a first attempt becomes `ERROR`.
5. **Reading data** — bank connections, accounts and booked transactions are read from
   `GET /api/v2/bankConnections`, `/api/v2/accounts` and `/api/v2/transactions`, paged
   with `page` (1-based) and `perPage`, each response carrying
   `paging: { page, perPage, pageCount, totalCount }`.
6. **Revocation** — `DELETE /api/v2/bankConnections/{id}` with the user token. On
   success the identity is deleted and the row becomes `DISCONNECTED`; imported local
   transactions are kept. If revocation fails, the identity is kept, the row becomes
   `ERROR`, and the owner can retry. `NOT_FOUND` is treated as already revoked.

## Data model (M20-02)

- `BankConnection`: workspace-scoped, nullable `externalConnectionId` (null while
  PENDING), bank name, status, authorisation expiry, last sync fields.
- `BankIdentity`: one per connection; encrypted username and password.
- `BankAuthorizationState`: the single-use state, its hosted form id, action
  (`CONNECT`/`REAUTHORIZE`), expiry and `usedAt`.
- `BankAccountLink`: one external account mapped to one internal account, with the
  masked identifier and the currency. `accountId` is unique (one bank source per
  internal account) and `(connectionId, externalAccountId)` is unique.
- `BankIgnoredTransaction`: the external reference of a locally deleted or
  retention-purged imported row, unique per workspace. It is written in the same
  transaction as the deletion.
- `BankConnection.lastRunCounters` and `syncStartedAt`: the counters of the last run and
  the atomic per-connection run guard.
- No transaction or account relation exists on these rows, so disconnecting or
  dropping a connection can never delete ledger data. A link is deleted on unmap
  without touching the internal account or its transactions.

The migration is additive (`20261125120000_add_bank_connections` and
`20261130120000_add_bank_account_links`). Rollback drops the four tables and two enums
and leaves every other table untouched.

## Account mapping (M20-03)

`/budget/bank` lists each connection with one of the display states
(`Connexion bancaire non configurée`, `Non connectée`, `Autorisation en cours`,
`Connectée, jamais synchronisée`, `Synchronisée`, `Réautorisation requise`,
`Échec de synchronisation`, `Déconnectée`). For a connected bank it reads the external
accounts with the user token; the client masks the IBAN/account number to its last four
characters before it leaves the server, and the full value is never stored.

Mapping a `BankAccountLink` is a Server Action that re-reads the external account from
finAPI, then:

- links an existing internal account only if it belongs to the workspace, is not
  archived and has the same currency — no conversion, ever;
- or creates a new internal account in the external currency, with the owner-confirmed
  name and the suggested type;
- refuses a duplicate link (one bank source per internal account, one mapping per
  external account).

Unmapping deletes the link only. It never deletes the internal account or its
transactions.

## Synchronisation (M20-04)

`src/modules/bank/sync.ts` implements one bounded run per connection:

- only a `CONNECTED` connection with at least one mapped, active account is read;
- booking date is `bankBookingDate`, falling back to `valueDate`; never `now()`;
- only booked transactions are imported. Pending transactions are requested from
  `/api/v2/pendingTransactions` and counted as `skippedPending`, never imported;
- negative amounts become `EXPENSE`, positive amounts `INCOME`, zero is rejected;
- the external reference is `finapi:{externalAccountId}:{transactionId}`; a reference
  longer than `IMPORT_REF_MAX` is rejected, never truncated;
- an existing reference is never updated. If its amount, date or label changed at the
  bank, the run counts a discrepancy (`changed`) and leaves the local row alone;
- the CSV duplicate identity (operation date + normalised label + amount) is checked
  against the account. The scan is bounded; when the bound is hit the import still runs
  with external references and the counters say `duplicateScanTruncated`;
- a locally deleted or retention-purged imported row is in `BankIgnoredTransaction` and
  is skipped;
- rows are inserted with `createMany` and `skipDuplicates`; a failed batch does not
  roll back rows already imported for earlier accounts;
- an atomic `syncStartedAt` claim makes a concurrent run return `SKIPPED_RUNNING`; a
  claim older than 10 minutes can be taken over;
- counters are persisted in `BankConnection.lastRunCounters`; `lastSyncedAt` advances
  only when every mapped account succeeded. The first import requests everything finAPI
  returns; later imports ask from `lastSyncedAt - 7 days` by import date.

**Known limitation:** a transfer between two linked accounts arrives as two booked
transactions and is imported as a separate income and expense. The monthly balance stays
correct, but income/expense totals overstate transfer volume until the owner links the
two rows manually.

## Manual and scheduled runs (M20-05)

- The `/budget/bank` action runs one connection for the signed-in owner. It applies a
  60-second cooldown and shares the four-updates-per-day cap.
- `npm run bank:sync` (`src/jobs/bank-sync.ts`) is the external-scheduler entry point.
  It processes at most 100 `CONNECTED` connections not already attempted today (UTC),
  one at a time, and prints a JSON summary of statuses and counters. A manual refresh
  today skips the scheduled pass for that connection.
- No PSU metadata is sent for a background update, and no extra personal data is
  collected: the trade-off is that background syncs count as ordinary provider updates,
  hence the four-per-day cap. If finAPI reports `UNAUTHORIZED`/`REAUTH_REQUIRED`, the
  connection is marked `REAUTH_REQUIRED` and excluded from future runs until the owner
  reauthorises.
- The number of attempts is an atomic claim (`syncAttemptDate`, `syncAttemptsCount`), so
  two processes cannot exceed the cap or run the same connection concurrently.
- `bank.sync` audit entries carry the trigger, status and counts only.

## Client boundaries (M20-01/M20-02)

`src/modules/bank/finapi-client.ts`:

- fixed origins; callers pass a path only, never an absolute URL;
- HTTPS only, bounded timeout per attempt, bounded retries reusing
  `createRetryingFetch` (429/5xx, `Retry-After`, capped wait);
- responses are size-limited and validated with zod;
- errors are `FinApiError` codes only — `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`,
  `RATE_LIMITED`, `NETWORK`, `HTTP_ERROR`, `INVALID_RESPONSE`, `REAUTH_REQUIRED` —
  never a response body, token, IBAN or label;
- no database access and no import of budget or real-estate code.

Configuration (`src/modules/bank/config.ts`): all four required `FINAPI_*` variables
absent means the feature is disabled; a partial or invalid set fails on first use
without stopping the application. `FINAPI_WEB_FORM_BASE_URL` is derived for the two
known finAPI hosts and required for a custom host. `AUTH_URL` is required to build the
browser return URL and must be HTTPS. `FINAPI_WEB_FORM_REDIRECT` (default true) turns
the browser redirect off for an `UNLICENSED` mandator. All values are server-only and
never reach the client bundle.

## Local development callback

finAPI calls the callback server-side, so `FINAPI_REDIRECT_URL` always needs a public
HTTPS origin. Run a quick tunnel to the application:

```bash
cloudflared tunnel --url http://localhost:3000
# .env
FINAPI_REDIRECT_URL=https://<tunnel-host>/api/bank/callback
```

Two modes:

- **Callback-only** (`FINAPI_WEB_FORM_REDIRECT=false`, required for an `UNLICENSED`
  trial): the browser return is not used, so `AUTH_URL` may stay
  `http://localhost:3000` and you sign in normally. The server callback finalises the
  connection; there is no automatic return to the app. A quick-tunnel hostname change
  only means updating `FINAPI_REDIRECT_URL` before the next authorisation.
- **Hosted redirect** (`FINAPI_WEB_FORM_REDIRECT=true`): finAPI refuses an HTTP
  `redirectUrl`, so `AUTH_URL` must also be the HTTPS tunnel origin, and you must sign
  in **through the tunnel**. The session cookie is bound to the origin that set it; a
  localhost session would be refused by the browser-return state check.

`readFinApiConfig` refuses an HTTP `AUTH_URL` in redirect mode with a clear message, so
the failure is local instead of a finAPI `400 redirectUrl`.

## Known limitations

- An `UNLICENSED` mandator cannot use the browser redirect: with
  `FINAPI_WEB_FORM_REDIRECT=false`, the owner must return to the application manually
  after completing the hosted form; the server callback still finalises the connection.
- No transaction is imported until a mapping exists and a run is triggered; the
  scheduler is an external cron/systemd trigger, not a loop in the web process.
- A transfer between two linked accounts imports as separate income and expense rows
  (the monthly balance stays correct).
- A manual refresh is limited to one per minute and four provider updates per connection
  per UTC day.
- The 30-minute state TTL is shorter than some bank flows: a form completed later is
  ignored and the connection stays PENDING.
- If the local write fails after the finAPI identity and form are created, an unused
  finAPI user may remain; clean it in the finAPI dashboard.
- Duplicate starts can leave a PENDING/ERROR row; the first completed connection wins
  and the duplicate is marked `DUPLICATE_CONNECTION`.
- Disconnect keeps the encrypted identity when finAPI revocation fails, so the owner
  can retry; the local row then stays `ERROR`.
- No transaction is imported and no account is mapped yet (M20-03, M20-04).
- Nothing is scheduled (M20-05): reauthorisation and synchronisation are manual.
- The transfer limitation, historical depth, update limits and PSD2/GDPR documentation
  belong to M20-04, M20-05 and M20-06.

## Sources

- [finAPI — Authorization and creation of a user identity](https://documentation.finapi.io/access/authorization-and-creation-of-a-user-identity)
- [finAPI — Callbacks and redirects](https://documentation.finapi.io/webform/callbacks-redirects)
- [finAPI — Web Form 2.0 basics](https://documentation.finapi.io/webform/web-form-2-0-basics)
- [finAPI — Migrating from Web Form V1 to 2.0](https://documentation.finapi.io/webform/migrating-from-web-form-v1-2-0)
- [finAPI — Obtain authorization via Open Banking Access](https://documentation.finapi.io/dippd/obtain-authorization-via-open-banking-access)
