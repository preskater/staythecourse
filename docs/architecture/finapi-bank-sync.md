# finAPI bank synchronisation — assumed flow

**Status: partially confirmed.** Sandbox client credentials were validated on
2026-11-25: `POST /api/v2/oauth/token` with `client_credentials` returns a bearer
token with `scope=all`. The Web Form 2.0 contract, the callback configuration and
whether a finAPI user identity is required still have to be confirmed with finAPI.
M20-01 adds only a server-side client; no page, route or action is enabled until the
contract below is confirmed and M20-02 ships.

Scope: read-only account information (AIS). The application never receives bank
credentials, TANs or SCA challenges, never initiates a payment, and never writes to
the bank.

## Contract to confirm before M20-02

- Access API entitlement and the sandbox/production credentials.
- Web Form 2.0 availability and the real callback configuration.
- Whether a finAPI **user identity** is required for data endpoints, or whether the
  web-form flow exposes the connection at client level.
- Supported banks relevant to the owner, pricing, data-processing terms, retention
  and revocation procedure.
- Exact callback fields (`callbacks.finalised`, `callbacks.webFormRequired`) and
  their spelling in the contracted version.

## Assumed flow

1. **Client authentication** — `POST {FINAPI_BASE_URL}/api/v2/oauth/token`,
   `application/x-www-form-urlencoded`, body
   `grant_type=client_credentials&client_id=…&client_secret=…`. The response carries
   `access_token`, `token_type`, `expires_in` and `scope`. The token is cached in
   memory until one minute before expiry.
2. **User context (to confirm)** — Access API data endpoints are documented as
   requiring a user token (`grant_type=password` with a finAPI user identity).
   M20-02 stores that identity's credentials encrypted with `encryptSecret`; no
   credential is ever returned to the browser. The bank search used by M20-01 is a
   client-level endpoint and needs no user identity.
3. **Hosted authorisation** — Web Form 2.0 creates a bank-connection import form with
   `POST https://webform-live.finapi.io/api/webForms/bankConnectionImport` (sandbox
   equivalent to be confirmed), body including `bank.id`, `bankConnectionName`,
   `allowedInterfaces`, `maxDaysForDownload` and account types. A completed form
   answers `201` with `{ id, url, createdAt, expiresAt, type, status }`; the owner is
   sent to `url`. The application never hosts the bank form.
4. **Callbacks** — the request registers server-side callbacks:
   - `callbacks.finalised`: POST body `{ webFormId, status, bankConnectionId?,
     errorCode? }`, with `status` ∈ `COMPLETED`, `COMPLETED_WITH_ERROR`, `EXPIRED`,
     `ABORTED`.
   - `callbacks.webFormRequired` (update flow): body `{ taskId, status, webForm:
     { id, url, status } }`, with `status = WEB_FORM_REQUIRED` and
     `webForm.status = NOT_YET_OPENED`.
   The callback route must therefore be publicly reachable, idempotent and bounded
   (M20-02).
5. **Reading data** — bank connections, accounts and booked transactions are read
   from `GET /api/v2/bankConnections`, `/api/v2/accounts` and
   `/api/v2/transactions`, paged with `page` (1-based) and `perPage`, each response
   carrying `paging: { page, perPage, pageCount, totalCount }`.
6. **Revocation** — disconnect calls the documented finAPI revocation/deletion
   endpoint, then stops synchronisation. Imported local transactions are kept.

## Client boundaries (M20-01)

`src/modules/bank/finapi-client.ts`:

- fixed `FINAPI_BASE_URL`; callers pass a path only, never an absolute URL;
- HTTPS only, bounded timeout per attempt, bounded retries reusing
  `createRetryingFetch` (429/5xx, `Retry-After`, capped wait);
- responses are size-limited and validated with zod;
- errors are `FinApiError` codes only — `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`,
  `RATE_LIMITED`, `NETWORK`, `HTTP_ERROR`, `INVALID_RESPONSE`, `REAUTH_REQUIRED` —
  never a response body, token, IBAN or label;
- no database access and no import of budget or real-estate code.

Configuration (`src/modules/bank/config.ts`): all four variables absent means the
feature is disabled; a partial or invalid set fails on first use without stopping the
application. `FINAPI_*` values are server-only and never reach the client bundle.

## Local development callback

finAPI calls the callback server-side, so it needs a public HTTPS origin even during
development. With the application on `localhost:3000`, run a quick tunnel and point
`FINAPI_REDIRECT_URL` at its hostname plus `/api/bank/callback`:

```bash
cloudflared tunnel --url http://localhost:3000
```

Two constraints:

- a quick-tunnel hostname changes on every restart; update `.env` (and any callback
  registered per request) after restarting it. A named Cloudflare tunnel or a staging
  deployment gives a stable URL;
- keep browsing on `http://localhost:3000` and use the tunnel only for finAPI's
  server-to-server callback. A session cookie is bound to the origin that set it, so a
  browser sent to the tunnel hostname would arrive without the localhost session.

## Known limitations

- The assumed callback/creation fields are from public documentation; the contracted
  version may differ and must be rechecked before M20-02.
- No real network call is made by the application or the tests in M20-01.
- The transfer limitation, historical depth, update limits and PSD2/GDPR documentation
  belong to M20-04, M20-05 and M20-06.

## Sources

- [finAPI — Authorization and creation of a user identity](https://documentation.finapi.io/access/authorization-and-creation-of-a-user-identity)
- [finAPI — Callbacks and redirects](https://documentation.finapi.io/webform/callbacks-redirects)
- [finAPI — Migrating from Web Form V1 to 2.0](https://documentation.finapi.io/webform/migrating-from-web-form-v1-2-0)
- [finAPI — Obtain authorization via Open Banking Access](https://documentation.finapi.io/dippd/obtain-authorization-via-open-banking-access)
