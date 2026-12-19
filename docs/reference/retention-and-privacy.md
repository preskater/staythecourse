# Retention and privacy

What the dashboard stores, what it deliberately refuses to store, how long data lives,
who can reach it and how it is deleted. This page describes the shipped behaviour; it
is not legal advice. The operator remains responsible for hosting, backups, data
subject requests and any legal assessment of their use of the product.

## Principles

- **Your own database.** Personal and company data stay in the PostgreSQL database the
  operator runs. The application adds no third-party telemetry, analytics, error
  capture, advertising pixel or external font. The only outbound network calls come
  from the connectors the owner configures (GitHub/GitLab, AI providers, Stripe,
  finAPI) and from package/build tooling.
- **Least data.** Provider adapters read only the fields the interface displays. No
  source code, prompt, completion, bank credential, raw provider payload, statement,
  attachment or document is copied into the dashboard; the bank module never stores a
  full IBAN (the separate quote module stores the seller's own payment details for
  printing, see below).
- **Secrets server-side.** Passwords are bcrypt hashes; provider tokens/keys and the
  finAPI identity are encrypted with AES-256-GCM using `INTEGRATION_ENCRYPTION_KEY`.
  No secret is returned to the browser (not even masked), logged, audited or put in a
  client bundle.
- **Unknown is not zero.** A missing value stays unknown rather than being stored or
  displayed as a zero.
- **Fictitious examples.** Demo data, tests, smoke checks, CI and documentation use
  invented values only. Never paste real transactions, addresses, tokens, passwords or
  documents into them.

## Data stored and never stored

| Module / family | Stored | Never stored |
| --- | --- | --- |
| Identity and workspace | Account name and e-mail, bcrypt password hash, workspace and memberships with roles, workspace entitlement plan key (no pricing or payment data), invitations (invited address, role, SHA-256 token digest, expiry/revocation/acceptance dates; the raw link is shown once), sessions (coarse client label `WEB`/`MOBILE`/`UNKNOWN`, created, last seen, revoked), onboarding step decisions and privacy acknowledgement instant. | Public sign-up; raw invitation token; raw JWT; IP address; full user agent; browser fingerprint; e-mail bodies (the application sends no e-mail). |
| Audit trail | Append-only `AuditEvent`: workspace, nullable actor, action code, coarse entity type/identifier, outcome, redacted metadata (counts, codes, calendar days, references). | Labels, amounts, passwords, tokens, e-mail addresses, full payloads; update or delete from the application. |
| Budget | Accounts, categories, transactions (date, label, signed amount, currency, notes, external reference, transfer group, reconciled day), budgets, budget recommendation decisions and shared aggregates, salary settings/rates/work days, recurring definitions and occurrences, goals/contributions, alert rules and alert episodes (message inputs such as amounts, names and dates, stored as plain strings; the French sentence is recomputed at render). | Banking credentials; full bank identifiers; card numbers. Bank-imported transactions are ordinary budget rows (see the bank row below). |
| Real estate | Properties (including address if entered), valuations, property loans, cashflows, dated events (optional informational amount), due-state derived at render. | Documents, attachments, deeds, photos; market prices or external benchmarks. |
| Loans (budget) | Loan registry terms (purpose, lender, principal, rate, term, deferral, insurance mode and amounts, manual balance snapshot and date). | Amortisation schedules (none is stored) and bank credentials. |
| Micro-business | Clients (contact, address, legal identifiers), projects, invoices/credit notes, payments, refunds, write-offs, billing rates, confidential internal cost rates (owner-only), recurring business expenses, repository/project mappings. Quotes: seller/client snapshots, lines, payment method, and **the seller's own payment-account details (bank name, IBAN, BIC)** printed on the document; seller settings hold SIREN/VAT numbers, address, logo as a data URL and default legal texts. Stripe snapshots: customer id/name/creation, invoices with lines and server-side metadata, charges, refunds; matching decisions and their evidence. | Customer e-mail, address, phone or payment method from Stripe; hosted invoice/PDF public links; charge/refund invoice links (left null, never guessed); the provider key in clear; documents or PDFs uploaded by the user. |
| Integrations (GitHub/GitLab) | Connection metadata and encrypted token, project snapshots (metadata, description presence boolean and topic count, not text), open issues and pull requests (title, number, URL, author, assignees, labels, milestone, comment count, dates), milestones and counters, CI runs and jobs (status, conclusion, workflow, runner labels, timestamps; no logs/output), delivery metadata (pull/merge requests, files path and line counts, reviews author/verdict/instant, commits SHA/author login/instant, releases, deployments), GitLab timelogs (no summary text), canonical time entries (minutes, spent day, optional person/project mapping), agent runs (metadata only), signals (URL only), sync runs (counters, duration, safe error code, retries), Actions/CI usage totals, conditional cache validators. | Source code, diffs, pull-request descriptions, issue/comment/review texts, commit messages, CI logs/job output, pipeline artifacts, GitLab timelog summaries, prompts or completions for agent runs. GitLab additions/deletions/changed files stay `null`, never a fake zero. |
| AI costs | Provider connections with encrypted key (OpenAI, Anthropic, OpenRouter, Cursor); imported cost lines (metadata: provider, scope, amounts, period, dimensions) and usage lines (token/request counts); provider invoices typed by hand (metadata only); subscriptions/seats, allocation policies and versions, cost entries and allocations, exchange-rate snapshots, AI budgets, Copilot seat counts and daily usage activity (no member login). OpenRouter per-key data is server-side only. | Prompts, completions, message content, uploaded files; invoice PDFs/documents; provider account passwords. OpenAI/Anthropic/OpenRouter/Cursor keys are never shown back; Cursor member lines carry an opaque id, not a name or e-mail. |
| Bank (finAPI AIS) | Five tables: `BankConnection` (external connection id, bank display name, status, consent expiry, last sync/attempt, counters), `BankIdentity` (encrypted finAPI user identity), `BankAuthorizationState` (single-use state, 30-minute validity, bound to session/user/workspace/connection, kept after use for replay protection), `BankAccountLink` (external account id, masked IBAN last four characters, currency, internal account id), `BankIgnoredTransaction` (external reference of a deleted imported row and a safe reason). Imported transactions are budget rows. | Bank credentials, TANs, SCA challenges, full IBAN, BIC, account-holder identity, statements, attachments, raw finAPI payloads, secrets/labels/amounts in logs, audit metadata, errors or client bundles. |
| Documents and attachments | Quoting logo as a resized data URL on seller settings/quotes. | Any document or attachment store; no file volume exists. |
| Reference quote seed | `reference/devis.local.json` (gitignored, absent from Docker build context) may hold a real reference quote for local seeding. `SEED_QUOTE_DEMO=true` seeds a fictitious quote instead. | That reference file in Git, a Docker image, a CI artifact or a test fixture. |
| Demo workspace | Reserved id `demo-workspace`, dedicated `DEMO_OWNER_EMAIL` account, deterministic fictitious rows and onboarding steps marked skipped. `npm run demo:reset` deletes and rebuilds only that workspace in one transaction. | Any real data or provider credential; the production workspace is untouched. |

The bank module's full compliance summary (purpose, processors, consent duration,
revocation, rollback) is in
[Bank connections](../operations/bank-connections.md#privacy-and-compliance).

## Secrets and encryption

| Secret | Storage | Exposure rule |
| --- | --- | --- |
| User passwords | bcrypt hash on `User` | Never returned; sign-in failures do not reveal whether the address exists; password change revokes all sessions. |
| Provider tokens and keys (`IntegrationConnection`, `AiProviderConnection`, `BillingConnection`) | AES-256-GCM ciphertext with `INTEGRATION_ENCRYPTION_KEY`; a tested key is stored only on success | Only `hasStoredToken` / connection summaries reach the browser; revocation erases the ciphertext and keeps the row so imported data stays linked. |
| finAPI user identity (`BankIdentity`) | AES-256-GCM ciphertext with `INTEGRATION_ENCRYPTION_KEY` | Decrypted only server-side to obtain a user token; disconnect clears it while keeping imported transactions. |
| `AUTH_SECRET`, `INTEGRATION_ENCRYPTION_KEY`, `FINAPI_*`, seed/demo passwords | Environment / deployment secret store; `.env` is git-ignored, `.env.example` has fictitious values | Never in Git, a Docker layer, a dump, a log or an audit row. A backup restore needs the same `INTEGRATION_ENCRYPTION_KEY`; a wrong key cannot decrypt. |
| Outbound credentials in URLs/logs | Sent only in provider headers by server-side adapters | Provider errors persist only safe codes; stored error strings are rendered only when they match an allowlisted code shape. |

Operational procedures: [Token and secret rotation](../operations/token-rotation.md),
[Backup and restore](../operations/backup-restore.md#key-custody).

## Permissions, exports and deletion

- Roles, record scopes (`PRIVATE`, `SHARED`, `READ_ONLY`) and the owner-only
  `read-internal-rates` permission are described in
  [Permissions and scopes](./permissions-and-scopes.md). Private rows never enter
  another member's lists, totals, search results or exports.
- **Exports** are on demand and authenticated: five CSV files (transactions, properties,
  budgets, goals, alerts) and one Markdown situation summary. Every export is
  `Cache-Control: no-store`, owner/workspace-scoped, bounded (CSV 10 000 rows with
  `X-Export-Truncated: true`, summary 200 rows per list with an in-document cut notice),
  neutralises spreadsheet formulas in CSV cells, escapes owner text in Markdown, and
  writes one audit entry (`export.transactions`, `export.properties`, `export.budgets`,
  `export.goals`, `export.alerts`, `export.summary`) before the response; a file whose
  audit entry cannot be written is withheld. The summary reuses the screens' pure
  functions and writes nothing.
- **Deletion**:
  - Transactions can be deleted from the budget table after confirmation; both legs of
    a linked transfer delete together; a transaction linked to a property cashflow is
    refused. Deleting an imported bank row writes a tombstone so it is not reimported.
  - Budgets, goals, recurring series, business expenses, quotes and their lines,
    mappings and draft ledger data can be edited or deleted according to their rules;
    a series whose occurrence is already decided cannot be deleted (stop it with an end
    date); a draft cost entry can be deleted while a finalized entry is immutable and
    corrected by a new entry.
  - Accounts are archived (never deleted) and keep their history; categories can be
    merged or deleted with usage counts shown first (a kind change is refused while
    referenced); clients and projects are archived rather than deleted.
  - Properties can be edited, sold (a dated event, not a deletion), or deleted with
    their cashflows and loans after an explicit choice; deleting a property is a real
    cascade.
  - AI provider and billing credentials are revoked by erasing the ciphertext; imported
    rows keep their connection. Replacing a GitHub/GitLab token overwrites the encrypted
    token and clears its cache validators. Disconnecting a bank connection revokes at
    finAPI, clears the encrypted identity and keeps imported transactions; on
    decommissioning the operator revokes the connection/client at finAPI and may drop
    the bank tables (procedure in
    [Bank connections](../operations/bank-connections.md#rollback)).
  - Deleting a code-hosting connection cascades its snapshots, runs and cache rows.
    Audit events are append-only from the application and leave only through the
    365-day cleanup.
  - Revoking a session or changing the password signs the device out immediately.
- **Known workflow gap**: there is no single-click full-workspace export, erasure or
  account/workspace deletion workflow with an audit receipt (M18-05). Until it ships,
  full deletion is an operator procedure on the database and backups.

## Retention by data class

The repository ships fixed, documented lifetimes for three history tables and applies
them through the manual operator job `npm run db:cleanup` (`src/jobs/retention.ts`,
`prisma/cleanup.ts`). Nothing schedules it; wire it to cron/systemd or the platform
scheduler. It is workspace-scoped, bounded by the cutoff and safe to re-run. It is not
dry-runnable and does not write an audit entry today (M18-06).

| Data class | Default lifetime | Rule / mechanism |
| --- | --- | --- |
| Ordinary application data (budget, real estate, micro-business, loans, quotes, cost ledger, AI/billing/bank rows, agents, onboarding, notifications/alerts) | No automatic expiry | Kept until the owner deletes/archives it or the database is removed. Finalized cost entries and exchange-rate snapshots are immutable. Backups keep it as long as the operator keeps backups. |
| Provider snapshots (projects, open issues/pull requests, milestones, CI runs/jobs, Actions/CI usage) | Current state | Replaced/pruned on each successful full read; closed issues leave at the next full read of their repository; CI runs of a repository are replaced per read; snapshots of an untracked repository are removed; the `SyncRun` history is bounded separately below. |
| Conditional cache validators (`ProviderCacheEntry`) | 7 days without a refresh | Never sent once `changedAt` is older than 7 days (full re-read follows); rows of untracked repositories and entries not refreshed within 7 days are deleted on the next save; token change deletes them; connection deletion cascades. |
| Synchronisation run history (`SyncRun`) | **90 days** (`SYNC_RUN_RETENTION_DAYS`) | `db:cleanup` deletes runs older than 90 days per workspace, always keeping the most recent successful run of each connection so freshness survives a pause. |
| Delivery history (`PullRequestSnapshot` + files/reviews/commits/issue links, `ReleaseSnapshot`, `DeploymentSnapshot`, GitLab `TimeEntrySnapshot`) | **395 days** (`DELIVERY_RETENTION_DAYS`, 13 months) | `db:cleanup` deletes pull requests by last provider update and releases/deployments/timelogs by their own date; children cascade. A linked `AgentRunPullRequest` follows the pull request, while the raw URL stays in `AgentRun.deliveryLinks`. |
| Audit trail (`AuditEvent`) | **365 days** (`AUDIT_RETENTION_DAYS`) | `db:cleanup` deletes by workspace and `createdAt` only. This operator job is the only deletion path. |
| Sessions | No automatic expiry job | Rows stay until revoked (sign-out, password change, account action) or the user is deleted; revocation refuses the token on the next request regardless of JWT lifetime. |
| Invitations | 7-day validity, no cleanup job | Expired, revoked and accepted rows stay in the list as history; a second acceptance is refused. |
| Bank authorisation states | 30 minutes | Single-use; expired states are invisible to the callback and cannot be reused; rows are kept after use for replay protection. |
| Bank connection / identity / tombstones | Until disconnected / deleted | Disconnect clears the encrypted identity and revokes at finAPI; imported transactions and tombstones stay. |
| Onboarding acknowledgement | Kept as the consent record | Recording or skipping a step updates the onboarding row only. |
| Demo workspace | Until `npm run demo:reset` | Reset deletes and rebuilds only `demo-workspace` with fictitious data. |
| Backups | Operator's retention policy | `backup.sh` can prune complete dump sets older than `BACKUP_RETENTION_DAYS` after writing a new dump (off by default; the newest is never pruned). The scripts still do not encrypt or ship dumps off-host: define a retention (for example 7 daily, 4 weekly, 12 monthly) and store copies encrypted off-host. A pre-restore safety dump written by `restore.sh` follows the same handling. |

`npm run db:cleanup` prints deleted counts per policy. Its three policies
(`cleanUpSyncRuns`, `cleanUpAuditEvents`, `cleanUpDeliveryHistory`) are the only
automated purges in the repository. There is no per-class configuration, dry-run mode,
legal hold or audit entry for a purge (M18-06).

## Backups and restore

- A backup is a `pg_dump` of the whole database: every table, including the encrypted
  provider credentials, the bank tables, the audit trail and the delivery history.
- The dump never contains environment secrets (`INTEGRATION_ENCRYPTION_KEY`,
  `AUTH_SECRET`, `FINAPI_*`, seed/demo passwords). Restoring encrypted credentials on
  another stack requires the same `INTEGRATION_ENCRYPTION_KEY` kept separately; a
  wrong key fails decryption without yielding a usable secret. Rotating the key makes
  older dumps' ciphertext unreadable — re-enter tokens or reconnect the bank.
- `backup.sh` writes a checksum and metadata and optionally prunes old sets beyond
  `BACKUP_RETENTION_DAYS`; `verify.sh` restores into a throwaway container, checks
  required tables and counts and writes the `.verification.json` read by diagnostics;
  `restore.sh` verifies, requires `RESTORE_CONFIRM_TARGET`, dumps an existing target to
  a pre-restore safety file, stages into a temporary database and only then replaces
  the target (a corrupt archive leaves the target untouched). `scheduled-backup.sh`
  runs backup then verification and an optional post-verify hook; systemd/cron examples
  live in `infra/backups/systemd/`. `test-backup-cycle.sh` exercises the cycle in CI.
- A backup is only proven once verified. Verification proves restorability, not
  freshness, off-host copies or retention; diagnostics reads only the newest dump's
  small verification result and never opens the dump. Follow the operator procedure in
  [Backup and restore](../operations/backup-restore.md); record each backup/restore
  with `npm run audit:operation -- backup.run SUCCESS` (or `restore.run`).

## Processors, telemetry and rights

- **No third-party telemetry** is embedded. The application writes only its own server
  logs/database; logs must not contain tokens, amounts, labels or raw errors.
- **Optional processors** are chosen by the owner/operator and contacted only when
  configured: GitHub or a self-hosted GitLab (read-only API), the configured AI
  providers (OpenAI, Anthropic, OpenRouter, Cursor, GitHub Copilot), Stripe (read-only
  restricted key) and finAPI GmbH (read-only AIS, hosted consent). Their own terms,
  retention and sub-processors are between the operator and the provider; this
  repository does not invent them.
- **Hosting** is the operator's responsibility: PostgreSQL must not be exposed to the
  public Internet, the application must be served over HTTPS, dumps and backups must
  be protected/encrypted and access to the host restricted.
- **Data subject requests** (access, correction, export, deletion) are handled by the
  operator using the exports, the application's delete/archive actions, the cleanup job
  and database/backup procedures above. No legal advice is provided here; a commercial
  multi-tenant launch changes the legal basis, isolation and finAPI onboarding and
  needs its own assessment.

## Known gaps

- **M18-06 (retention policies)**: lifetimes are fixed in code; no per-data-class
  configuration, dry-run purge, legal hold or audited purge exists. Recording
  aggregates and snapshots have no dedicated retention beyond replacement rules.
- **M18-05 (export and deletion workflows)**: no full-workspace export/erasure receipt
  and no self-service account/workspace deletion; backups require operator handling.
- **M18-03 (developer telemetry privacy controls)**: there is no per-field opt-out or
  configurable snapshot minimisation; the only control is disabling a module or
  disconnecting a provider (which removes its snapshots and cache).
- **M18-01 (fine-grained permissions)**: four coarse roles plus the owner-only
  `read-internal-rates` permission; no per-member field-level masking.
- **At-rest encryption**: the application encrypts credentials only; database disk and
  logical dumps rely on the host's storage encryption and access control.
- **Quote payment accounts**: unlike the bank module, the quote module deliberately
  stores the seller's own IBAN/BIC to print on quotes; treat quote JSON backups as
  sensitive.
- **AI and billing imports**: provider import functions exist and store metadata, but
  they are not yet wired to a page or scheduled job (see [Limitations](./limitations.md)).
