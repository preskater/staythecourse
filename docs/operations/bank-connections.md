# Bank connections (finAPI)

Read-only account information (AIS) through finAPI Access and hosted Web Form 2.0.
The application never receives bank credentials, TANs or SCA challenges, and never
writes to a bank.

**Status:** the connection lifecycle exists (M20-02). Transaction import (M20-04), the
account-mapping page (M20-03), the scheduler (M20-05) and the final hardening (M20-06)
are not shipped yet. Do not present a PENDING or CONNECTED connection as importing
anything.

## Prerequisites

- A finAPI Access contract with Web Form 2.0 and sandbox/live client credentials.
- A public HTTPS callback URL (`FINAPI_REDIRECT_URL`); finAPI calls it server-side, so
  `localhost` works only through a tunnel. See
  [the integration note](../architecture/finapi-bank-sync.md#local-development-callback).
- `AUTH_URL` set to the origin the owner actually browses: the browser returns to
  `AUTH_URL + /api/bank/return`.

## Configuration

| Variable | Role |
| --- | --- |
| `FINAPI_CLIENT_ID`, `FINAPI_CLIENT_SECRET` | Default/app client used for the client token and user creation. |
| `FINAPI_BASE_URL` | Access API origin, HTTPS only (`https://sandbox.finapi.io` or `https://live.finapi.io`). |
| `FINAPI_WEB_FORM_BASE_URL` | Hosted form origin. Optional for the two known finAPI hosts (derived), required for a proxy or custom host. |
| `FINAPI_REDIRECT_URL` | Public server-to-server callback, without query or fragment. The state is appended per attempt. |
| `AUTH_URL` | Origin used to build the browser return URL. |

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
  ignored.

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

### 4. Disconnect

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
- No transaction is imported and no account is mapped yet (M20-03, M20-04).
- Nothing is scheduled (M20-05): reauthorisation and synchronisation are manual.
- The connection page, the six display states and the mapping UI are M20-03.

## Verification

- `npx vitest run src/modules/bank src/app/api/bank 'src/app/(app)/budget/bank-actions.test.ts'`
- With sandbox credentials: start a flow, complete the hosted form, confirm the row is
  `CONNECTED` and that no secret appears in the audit trail or logs.
- `npm run db:deploy` on a scratch database must apply the additive migration; the
  rollback drops `BankConnection`, `BankIdentity` and `BankAuthorizationState` without
  touching existing tables.
