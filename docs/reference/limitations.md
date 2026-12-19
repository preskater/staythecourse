# Limitations and non-accounting scope

What this product is, what it deliberately does not do, and which known gaps remain.
This page is the honest inventory: an open feature is named as a gap, not described as
implemented. It is not legal advice.

## Non-accounting positioning

The dashboard is a **personal steering companion** for a household, a solo
entrepreneur or a small business. It records the owner's own estimates, budgets,
invoices, costs and forecasts and computes management indicators so decisions can be
taken quickly and reproducibly.

It is **not**:

- an accounting system or statutory bookkeeping ledger — no double-entry, no VAT
  return, no balance sheet, no income statement, no statutory archive;
- a tax advisor or legal advisor — every tax, reserve, insurance or forecast figure is
  a planning estimate;
- a payment tool — it never initiates a payment, a standing order or a bank write, and
  bank access is read-only AIS through finAPI;
- an investment, credit or financial recommendation engine — projections use the
  owner's recorded amounts only and no market benchmark is read.

Keep statutory records elsewhere. If a figure is used for a declaration, verify it
against the source documents.

## Out of scope

- Payment initiation, official accounting, statutory statements and tax advice.
- Public sign-up: the seed creates the first account and invitations create the others.
- Writing to GitHub or GitLab; the integrations are read-only and expose no write call.
- Document or attachment storage: only the quote logo is stored (as a resized data
  URL); there is no file volume.
- Third-party telemetry, analytics or error capture.
- AI features beyond recording, importing and allocating costs: no prompt is sent and
  no completion is stored.
- A scheduler inside the web process: synchronisations, bank sync, retention cleanup
  and backups are manual actions or external jobs.
- Billing, invoicing, checkout and pricing: the entitlement hooks only express
  non-priced module sets and seat limits.

## Known gaps by area

### Permissions and exports

- **M18-01 (fine-grained permissions)**: four role presets (`OWNER`, `ADMIN`, `MEMBER`,
  `VIEWER`) plus the owner-only `read-internal-rates` permission. No custom roles, no
  per-module permission matrix and no field-level masking for members. An admin cannot
  see internal rates, person-level time or profitability.
- **M18-05 (export and deletion workflows)**: five CSV exports and the Markdown
  situation summary exist; there is no single-click full-workspace export, erasure
  receipt or self-service account/workspace deletion. Deleting everything is an operator
  database/backup procedure.
- Record scopes (`PRIVATE`/`SHARED`/`READ_ONLY`) apply to accounts, transactions,
  budgets and goals; other records are workspace-wide without a per-row scope.
- There is no workspace switcher in the interface yet: a session always resolves the
  user's oldest membership, so a user belonging to several workspaces only reaches the
  oldest one through the UI.
- **Commercial entitlement hooks (M19-07)** exist without pricing: a code plan catalog
  (`default` permissive, `restricted` placeholder with four modules and a two-seat cap),
  a per-workspace `WorkspaceEntitlement` plan key, server-side effective-module
  resolution and seat checks on invitations/acceptance. There is no billing, invoice,
  checkout, pricing value, plan-management UI or self-service plan change; an operator/
  future billing hook assigns plans with `setWorkspacePlan`. Unknown plan keys fail
  closed. Seat limits reserve capacity with live pending invitations at invite time,
  check active members at acceptance, and grandfather existing members when a plan
  shrinks; there are no per-module feature flags beyond module sets and seat counts.
  Background jobs and provider import entry points (GitHub/GitLab sync, bank sync,
  AI provider/Copilot imports, Stripe billing import) check the same effective-module
  gate and skip with an explicit `MODULE_DISABLED` or `NOT_ENTITLED` reason before any
  provider call, write or audit entry.

### Retention and privacy

- **M18-06 (retention policies)**: fixed lifetimes only — sync runs 90 days, audit
  365 days, delivery history 395 days — applied by `npm run db:cleanup`. No per-class
  configuration, dry-run mode, legal hold or audit entry for a purge.
- **M18-03 (telemetry privacy controls)**: snapshots are bounded by the adapters, but
  there is no per-field opt-out or configurable minimisation; the only control is
  disabling a module or disconnecting a provider.
- No automatic session/invitation/bank-state row cleanup; the cleanup job is not
  scheduled. Backup retention is opt-in (`BACKUP_RETENTION_DAYS` prunes old dump sets
  after a new backup is written); dump encryption and off-host copies remain manual.
- The database itself is not encrypted at rest by the application; credentials are
  encrypted, but disk/dump storage relies on the host.
- Quote payment accounts store the seller's own IBAN/BIC for printing, unlike the bank
  module, which never stores a full IBAN.

### Integrations (GitHub, GitLab)

- Read-only. No write, no re-run, no check-run creation.
- Only open issues and pull requests are stored (plus a 90-day delivery window for
  pull/merge requests). Closed issues leave on the next full read; there is no closed
  history, so open-to-merge time and issue throughput are shown as unavailable.
- No review state (draft flag, requested reviewers, review decision).
- GitLab coverage differs: projects, open issues, milestones, merge requests, pipelines,
  deployments and timelogs are read, but GitLab has no `CHANGES_REQUESTED` verdict
  (approval cycles only), line/file counts stay `null`, and review/defect attribution
  is metadata only.
- Issue and milestone reads are bounded to the most recently pushed repositories (and a
  page per repository); a repository outside the bound is reported as not read, never
  empty. CI reads cover at most 20 repositories; jobs only for at most five completed
  runs/pipelines per repository/project.
- Conditional requests (`ETag`/`Last-Modified`) apply to GitHub issues and milestones
  only, expire after 7 days, and are not used for the project listing or GitLab.
- GitHub Actions billing is optional and needs a broader organisation billing
  permission; 403/404 is stored as `NOT_AUTHORISED`, never zero. Without it, provider
  totals are absent.
- Stale data: a successful sync older than 24 hours is labelled stale. A failed sync
  keeps the previous `lastSyncedAt` and shows the failure; it never shows stale data as
  fresh.
- No scheduler entry point ships with the repository; manual sync or an external
  scheduled trigger is required. No real provider token is used in tests.

### AI costs

- Provider adapters (`OpenAI`, `Anthropic`, `OpenRouter`, `Cursor`, `GitHub Copilot`)
  and import functions exist at module level with tests, and credentials can be
  stored/tested/revoked on `/ai-costs/connections`, but **no page or scheduled job yet
  triggers an API provider import**. The shipped import page is the manual CSV import
  (`/ai-costs/import`). The end-to-end scenario calls the real import module directly
  with a mocked transport.
- Cost lines are metadata only; no prompt, completion, model price catalogue or
  per-request content is stored. The ledger has no model or API-key column, so there is
  no per-model budget and the explorer cannot filter by model/API key; allocations are
  not used to attribute shares in the explorer (it filters on the entry's own
  dimensions, so its unfiltered total matches the overview).
- Usage KPIs (requests, token classes, cache rate) read "not connected" until a usage
  data source feeds the overview; provider usage lines can be stored by the import
  module but are not displayed as those overview KPIs yet.
- No live exchange-rate feed: rates are manually recorded snapshots; a missing rate
  leaves a conversion unknown, never guessed. No purchase of provider spend: no spend
  cut-off, no gateway enforcement.
- Subscriptions cannot be edited (cancel and declare a new one); each pass books at most
  36 past renewals per subscription; allowance overage reads "no data" when no metered
  entry exists for the provider and currency.
- Billing-cycle forecast is a calendar-month estimate with a 14-day rate and at least
  5 days with metered spend; fewer days reads "insufficient data", never a total.
- Copilot exposes no price, so it has no `listCosts`; its figures are activity, never
  productivity, and no member login is stored. Copilot import is not wired to a page or
  scheduler yet.
- **M18-04**: there is no unified reconciliation/data-quality center; reconciliation
  lives on separate pages.

### Engineering and agents

- Labour requires `read-internal-rates` (owner only) and a monthly internal rate; a
  month with no rate keeps minutes visible and the amount unknown. There is no
  per-developer ranking or productivity score.
- Time entries currently come from GitLab timelogs (Toggl, Clockify and Harvest are not
  implemented). Person linking is explicit only; unmapped time stays unallocated and
  visible.
- CI waste/rework counts jobs only within the bounded job fetch; older jobs are
  unknown, not jobless. Unrated runner classes produce no invented cost.
- Agent metrics need at least 5 known values for a rate/median, otherwise they are
  withheld as "insufficient sample"; runs are capped at 10,000 per report; pull-request
  associations are never causality and cannot be attributed to one agent when several
  are linked.
- Agent policies and overrides are declarative records: there is no gateway that
  enforces an allowed-model list or override, and no management UI for policies yet.
  A policy change is audited but not versioned.

### Micro-business and billing

- Clients and projects are archived, never deleted; archived names remain reserved.
  Only owner/admin write commercial records.
- All invoice figures derive from rows on every read; there is no stored status. A
  credit note cannot exceed the outstanding balance or precede its invoice; an
  overpayment is refused. Manual and imported invoices are not deduplicated against
  each other, nor are accepted quotes and invoices; the cash forecast warns when those
  sources coexist.
- Repository-to-project mapping resolves most specific level first (folder → branch →
  label → milestone → repository); ambiguity goes to the review queue, never a guess.
- The 30/60/90-day cash forecast reads no bank balance and persists no assumptions
  (they live in reproducible URL parameters). Stripe payments cannot contribute to the
  observed payment delay (no invoice link and no paid date stored). A missing due date
  is listed separately, never dropped.
- **Stripe (M16-02)**: the adapter, credential helpers and import module exist with
  tests, but there is no page or scheduled synchronisation that imports Stripe data
  yet. The matching page (`/micro-business/matching`) exists for imported snapshots;
  imported snapshots are not written into `RevenueDocument` automatically, there is no
  legacy billing CSV import, no reassignment after a decision, and a metadata change
  after an automatic match is not re-evaluated. Charges/refunds carry no invoice link
  in the pinned API version.
- Quotes: PDF rendering opens one Chromium per request; autosave assumes one editor
  (two tabs overwrite in save order); the live preview may be taller than A4 while the
  PDF pagination is authoritative. The JSON backup import is additive and skips
  existing quote numbers. Real reference quote seed stays in the gitignored
  `reference/` and never ships.
- Recurring business expenses are computed on read, never materialised; definitions
  can be created and deleted, not edited into an occurrence. Every amount is a planning
  estimate, not a payment or tax advice.

### Profitability and advanced analytics

- Only profitability rule version **v1** exists. No profitability page yet (M15-03);
  the service is used by the end-to-end scenario and requires `read-internal-rates`
  (owner only).
- **M15-02 (forecast at completion)** is not implemented on this branch. No
  portfolio profitability view (M15-07), margin-risk alerts (M15-06) or agent cost
  coverage metrics (M15-04) yet. The end-to-end scenario asserts the M16-04 cash
  forecast instead.
- AI provider imports and time entries/internal rates do not write ledger `CostEntry`
  rows automatically: labour and imported AI costs are booked explicitly as ledger
  entries with their sources before margin includes them. There is no automatic bridge.
- Project profitability only recognises revenue from invoices (issue day or frozen
  recognition snapshot) and credit notes; payments, refunds and write-offs are cash
  events and never change recognised revenue. Currencies are never converted; a
  project in another currency has its own rows.
- Recommendations exist only for budget envelopes (M8-05) and are deterministic; there
  is no M17 recommendation framework. Commercial entitlement hooks exist (M19-07, see
  [Permissions and scopes](./permissions-and-scopes.md#plans-and-commercial-entitlements-m19-07)),
  but billing and pricing are deliberately absent.

### Budget, real estate and operations

- Amounts are exact and currencies are never converted; there is no implicit exchange
  rate. A single currency is aggregated at a time.
- A month with no transactions keeps its budget rows with a zero actual; an account
  with no operation has an unknown balance; the UI distinguishes unknown, absent and
  real zero.
- Transactions are editable and deletable in place; properties and their loans and
  events can be created, edited and deleted (a property deletion removes its cashflows
  and loans after confirmation). Property cashflow entries can be created from the
  interface but cannot yet be edited or deleted; a transaction linked to a property
  cashflow cannot be deleted.
- Loans have a projected schedule (M21-01) but no stored amortisation schedule
  (M21-02) and no account link (M21-03); a loan instalment is not booked as a
  transaction automatically. Missing rate/term/insurance/balance reads "unknown".
- Property financing is excluded from operating totals on purpose (it is already in the
  budget); selling costs are unknown before a sale; no market price is forecast.
- Property events are reminders with an informational amount; they never create a
  transaction.
- Bank validation has only run against the sandbox test bank so far; real-bank
  validation awaits a licensed production mandator. A transfer between two linked bank
  accounts imports as separate rows. The bank sync needs an external scheduler and is
  capped at four updates per connection per UTC day (60-second manual cooldown).
- No backups are scheduled by default: `scheduled-backup.sh` and systemd/cron examples
  ship for the operator to install, with opt-in retention pruning
  (`BACKUP_RETENTION_DAYS`). There are still no off-host copies and no encryption of
  the dump by the scripts, and no unauthenticated health endpoint. `restore.sh`
  requires `RESTORE_CONFIRM_TARGET`, writes a pre-restore safety dump when the target
  exists, and drops and replaces its target database (not a merge or point-in-time
  recovery). See
  [Backup and restore](../operations/backup-restore.md#what-is-still-manual).
- The demo workspace (`demo-workspace`) is reserved and rebuilt by
  `npm run demo:reset`; it is separate from production data and contains fictitious
  rows only.
- Module keys `automation` and `family` are reserved in the catalog and have no pages.
- A commercial multi-tenant/SaaS launch is not implemented in this codebase; the
  non-priced entitlement hooks above cover module sets and seats only, and a launch
  would still require billing, isolation, finAPI onboarding and legal review.
