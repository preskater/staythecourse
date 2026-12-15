# Dashboard

Personal steering companion: GitHub/GitLab project activity, real-estate assets
and a personal budget, in a single Next.js application.

Interface in French, code and comments in English. See `AGENTS.md` for the
project intentions and `docs/architecture/overview.md` for the design.

## Status

This is a **base project**: the foundations are in place and verified, and the
first functional slice (data entry, budget view, real-estate view, CSV export,
provider adapters) is implemented.

Working today:

- Authentication (Auth.js credentials, no public sign-up: the seed creates the first
  account, a single-use invitation creates the others), with a **Compte** page to
  change your own password.
- Workspace roles (`OWNER`, `ADMIN`, `MEMBER`, `VIEWER`) enforced server-side: a
  viewer can read but cannot write or export, an admin can manage members and modules
  but can never remove or demote the owner.
- Household members (`/members`, owner and admin only): invite an address with a role
  through a single-use 7-day link shown once (no e-mail is sent), revoke it, remove a
  member, change a role, or transfer ownership explicitly. The owner can never be
  removed or demoted silently. Every lifecycle event is audited.
- Personal budget: accounts, categories, transactions entered from the budget
  page, monthly totals per currency, filters, CSV export, deletion with confirmation,
  correction of an existing operation and two charts (a 12-month trend and the month's
  spending per category). The month's list is a small spreadsheet: rows are editable in
  place (Enter saves, Escape cancels; notes stay in the full form), columns sort, pages
  are counted rather than the list silently cut, a « Pointer » tick records the day a
  line was checked against a bank statement (with its own filter), an operation can be
  duplicated into a fresh form, and a text search can widen to every month. A
  « Virement entre comptes » form writes both legs of an internal transfer in one go
  (linked by a shared identifier, deletable as a whole, never across currencies).
  Monthly budgets per category and currency complete the picture: a positive planned
  amount, duplicates for the same month refused, currencies kept separate with no
  conversion, a one-click copy of the previous month's envelopes, and rolling 3-month
  averages shown as suggestions (display only, never stored).
  A **Comparaison** card on the Analyse tab reads the displayed month against the
  previous one and the same month a year earlier, per currency and per category.
  A **Suivi** tab compares that plan with reality: planned, actual and remaining per
  category and currency, with per-currency totals for the spending envelopes and the
  income goals under the table, over operation dates only, with refunds reducing their
  category and never a conversion between currencies.
  A **Prévisions** tab materialises the month's expected occurrences of recurring
  series — rent, subscriptions, salaries. Nothing counts in a total until a
  confirmation: confirming creates the transaction through the same path as a manual
  entry, while passing or discarding records an auditable decision and writes nothing;
  a series is stopped with its end date rather than deleted once an échéance is decided.
  The month's salary prévision from the simulator appears there too, as the first row of
  the échéances with its registration in place; once recorded it joins the month's
  decisions. Above the list, per-currency totals show the month's prévisionnel —
  expected income, expenses and net, confirmed movements included, passed and dismissed
  ones excluded — and below it a six-month scheduler lays out the coming échéances from
  the calendar (the simulated salary stays out of it: its calendar does not exist yet).
  Series run monthly, quarterly or yearly and can be edited — moving the cadence or the
  start date rebuilds the pending occurrences, and the start date locks once a decision
  exists.
  An **Objectifs** tab tracks savings or repayment targets: a positive target amount in
  one currency and a target date, with the current amount taken from the recorded
  balance of a linked account or from a manual starting amount completed by a dated
  contribution log (never ledger transactions).
  Progress is shown as an amount and a percentage, with the remaining and the monthly
  contribution — remaining divided by the whole months left, rounded half-up on cents —
  and a deadline that has passed or a reached target states why no contribution is
  defined. Missing or empty data reads "unknown", never zero, and no currency is ever
  converted (a linked account must match the goal's currency).
  Above the goals, a **seuil d'épargne conseillé** states the cushion a savings account
  should hold: six months of expected expenses (current month included) summed from the
  recurring series of the Prévisions tab, per currency and never stored, with a runway
  in months next to it. It reads the
  recorded balance of the accounts typed as savings — an unrecorded account stays
  unknown, never zero.
  A **Salaire** tab simulates earnings from an hourly rate **set per month** (a change
  point: it applies from the month you save it on, until the next one): one click on the
  calendar plans a day, a second marks it really worked, a third clears it. A booking
  button records the month's simulated amount (planned and worked days, each counted
  once, at that month's rate) as one income entry, in a default « Salaire » category —
  nothing is written before that click.
  A **Comptes** tab manages the reference data: recorded balances and the projected
  end-of-month balance per account (recorded balance + the month's pending occurrences,
  never the simulated salary), account rename/retype (the currency only while the
  account is empty), reversible archiving, and category rename, merge (repoints
  transactions, series and budgets, counting deleted duplicates out loud) and deletion
  with each category's usage shown before the click.
  A **CSV import** page (`/budget/import`) is the deliberate manual alternative to a
  bank connector: the file is parsed in the browser, the columns are mapped on a
  preview (signed amount or debit/credit pair, day-first French dates, parentheses for
  negatives), duplicates are skipped on request, and only the normalised rows reach a
  Server Action that validates everything again — nothing is uploaded before the
  preview, and nothing is sent to a third party.
  A **Prêts** tab (`/budget?tab=loans`) registers mortgages, vehicle, consumer, student and
  business loans: purpose, optional lender, principal, optional rate, term, deferral and
  an explicit insurance mode, plus a dated manual balance snapshot. A missing rate, term,
  insurance or balance reads « non renseigné », never zero; amounts stay exact in one
  currency and are never summed across currencies, and no amortisation schedule is
  computed. Archiving is reversible and keeps the history readable.
  Submitted values stay in the transaction and cashflow forms, so a second line is a
  small edit; the one-shot forms (account, category, property, password) clear themselves.
- Alerts: an **Alertes** page watches six deterministic rules — low account balance,
  budget overrun, budget threshold (the preventive one, below 100 % of an envelope,
  resolved when the overrun takes over), expense above a threshold, stale synchronisation,
  overdue property
  cashflow — each with its own configurable threshold and an explanation spelled out
  next to the setting. The engine runs on demand (opening the page or the dashboard),
  and the dashboard shows a banner as soon as an alert is active. Every alert states the
  data that triggered it; duplicates are suppressed by a fingerprint (rule + entity +
  period), dismissing one silences it until the situation resolves, and nothing ever
  writes to the ledger automatically. Missing data is never treated as an anomaly: an
  account with no operation, a never-synced connection or a partially-read month keeps
  the rule quiet.
- Normalized exports (M18-05): six additional CSV entities through the same
  `/api/export/<entity>` and `/api/export?entity=` routes — `costs`, `allocations`,
  `projects`, `revenue` (invoices and credit notes), `agents`, `recommendations` —
  requiring `export` plus the entity's read permission and active module; and one
  authenticated JSON archive `/api/export/archive` with normalized collections
  (including revenue movements, agent versions and run metadata, never captured
  prompts/completions or credentials), each bounded at 5,000 rows with `truncated`,
  permission-filtered collections listed in `omitted`, audited as `export.archive` and
  linked from the dashboard export menu. Formula-neutralised CSV conventions apply.
- Connector deletion (M18-05): integrations, AI provider connections and bank
  connections have a two-step preview page showing what is deleted vs kept, then an
  explicit confirmed deletion requiring `manage-credentials`; credentials are destroyed
  (AI through M11-05 revocation, bank revoked at finAPI first), ledger rows and imported
  transactions stay, and each deletion is audited (`integration.delete`,
  `ai_connection.delete`, `bank.delete`) with counts only.
- CSV exports: transactions (a month by default, `?year=YYYY` for a year or `?all=1`
  for every month, plus account/category/type/text/reconciliation filters and a
  `pointe_le` column), budgets (month or a whole-month window), goals and alerts (status
  filter), plus the properties file — all behind the session, `no-store`,
  formula-neutralised, and bounded at 10 000 rows rather than streamed (the decision is
  documented in the architecture notes). `X-Export-Truncated: true` says the cap cut the
  file. `/api/export?entity=transactions|properties|budgets|goals|alerts` selects the
  same builders as the per-entity routes; an unknown entity answers 400 before any read.
  `from`/`to` (`YYYY-MM-DD`, both inclusive) select an explicit window and win over the
  month/year/all scopes; a malformed or reversed window is refused with a 400 rather than
  silently exporting another period. Every delivered file writes one audit entry (scope,
  bounds, row count, truncation); a file whose entry cannot be written is withheld. An
  unknown value exports as an empty cell with its reason, never as a zero.
- Situation summary (`/api/export/summary`, behind the header's **Actions** menu on the
  dashboard and on the budget page — where it is scoped to the budget — plus a dedicated
  dashboard card): one Markdown document that describes the whole situation in one file,
  written to be read by a person **or handed to an assistant**. It opens with metadata
  (reference month, horizon, currency, active modules), a "Comment lire ce document"
  block fixing the conventions — exact decimals with a point, no currency conversion,
  signed amounts except the positive magnitudes of the realized tables, unknown ≠ zero,
  calendar days vs ISO instants, planned vs recorded — then a table of every section
  stating whether it is included, empty or absent (and why), then the sections: accounts
  and recorded balances, the reference month's actuals and budget tracking, recurring
  series, the month's forecast with its undecided movements, the simulated *and* booked
  salary per month, a projected end-of-month balance for the coming months, the savings
  cushion, goals, properties, loans, unsettled property due dates, micro-business
  projects and outstanding invoices, integration state and active alerts.
  `?scope=finance` narrows the document to the budget module (its sections, and only the
  alerts whose rule reads it), `?month=YYYY-MM` moves the
  reference month and `?horizon=1..12` sets how many months the schedule covers; an
  unknown scope or an out-of-range horizon answers 400 before any read. The document is
  **read-only**: it never materialises occurrences, recomputing them from the series the
  same way the Prévisions tab would, and every delivered file writes one `export.summary`
  audit entry — a file whose entry cannot be written is withheld.
- Audit trail (`/audit`): append-only and workspace-scoped entries for sign-in and
  refusals, sign-out, session revocations, password changes,
  transaction creation/edition/deletion/transfer/
  reconciliation/salary booking, salary-rate changes, module toggles, invitations and
  membership changes (invite, accept, revoke, remove, role change, ownership
  transfer), provider connections and synchronisations, exports, and operator
  backup/restore. Rows carry a
  timestamp, an action code, an entity reference, an outcome and safe metadata (counts,
  codes, calendar days) — never a label, an amount, a token or a password. Every writer
  goes through one server helper; nothing exposes an update or a delete, and the only
  pruning path is the documented 365-day operator job (`npm run db:cleanup`).
- Telemetry privacy (`/privacy`): metadata-only by default; prompt/completion content
  requires explicit workspace consent (and, when the run names a source connection, that
  connection's consent too), is stored in an isolated table never rendered, and is
  deleted immediately when the owner revokes workspace consent or deletes it. Consent
  state changes are serialized with ingestion and audited (`content.consent_change`,
  `content.delete`); captured content is kept 30 days by default through the
  retention job (M18-06). The same page shows and (for the owner) edits every retention
  window (`RetentionPolicy`): raw telemetry (sync runs 90 days, delivery history 395 days,
  agent-run metadata 365 days), prompts 30 days, costs 3650 days, audit events 365 days
  (minimum 365), Copilot aggregates 365 days, and financial records (transactions,
  budgets) never purged unless the owner opts in and the cleanup runs with
  `--include-financial`. Each workspace purge and its `retention.purge` audit entry
  commit in one transaction; a dry run deletes nothing and writes no audit entry.
- Data-quality center (`/data-quality`): read-only deterministic detectors for stale
  sources, missing cost dimensions and mapping gaps, transaction duplicate candidates
  (viewer-scoped, last 12 months), invoice variances (last 12 months) and incomplete
  sync/import periods, each linked to its resolution workflow. Permission-gated per
  domain, honest empty/inactive/error states, no automatic fixes and no raw payloads in
  findings (see the rules in `docs/architecture/overview.md`).
- Real estate: properties and cashflow entries entered from the real-estate
  page, occupancy status, totals, due dates. A **Financement** card tracks the loans
  of a property — capital, a dated outstanding-balance snapshot, rate, term, monthly
  payment and insurance — with create, edit and delete, kept deliberately apart from
  the operating figures: financing never enters the property totals, and a missing
  balance or rate reads "inconnu", never zero.
- Property detail page (`/real-estate/{id}`): acquisition price, append-only valuation
  history and current equity,
  full history (purchase, cashflows, loans, valuation, sale), and a **sale indicator**
  computing the net invested capital, the break-even sale price and the target price
  (break-even + the property's margin). A property can be edited, **sold** (date,
  price, costs — the page then shows the net proceeds and the gain) or **deleted**
  with its cashflows and loans; the removal panel asks which of the two is meant.
  Missing prices, costs or loan balances read "inconnu", never zero.
- Property performance indicators (property detail, « Indicateurs de performance »):
  rental income, operating expenses, NOI, gross and net yield, occupancy and cash flow
  after financing, over one explicit twelve-month window — the last twelve months
  (default) or a calendar year, chosen with `?period=`. A figure that cannot be
  computed says why (no acquisition price, incomplete year, another currency, missing
  loan payment) instead of showing a zero, and a window without any cashflow prints no
  figures at all.
- Micro-business (`/micro-business`, module key `micro-business`): clients and projects,
  both archived rather than deleted — archiving writes only a reversible stamp, so every
  field, date and client link survives and restoring clears it. A project carries an
  explicit billing model (`FIXED_PRICE`, `TIME_AND_MATERIALS`, `RETAINER`, `INTERNAL`,
  `NON_BILLABLE`), a status, its own reference currency and optional start/end dates; a
  billable model requires a client, and `INTERNAL`/`NON_BILLABLE` are shown as producing
  no revenue. Create/edit through `?editClient=` / `?editProject=`. A client record also
  carries the address and legal identifiers (SIREN/ID, VAT number) printed on quotes.
  Only `OWNER` and `ADMIN` write; every member of the workspace reads.
- Revenue (`/micro-business/revenue`): invoices and explicit credit notes, plus dated
  payments, refunds and write-offs (all positive magnitudes). Amounts, paid, outstanding
  and the status (open, partially paid, paid, overdue, written off, credited) are
  derived on every read from those rows — no status flag can go stale. Overdue starts
  the day after the due date, compared with the owner's calendar day. Overpayment is
  refused and the message names the credit-note path; a credit note never exceeds the
  remaining balance. Recognition is a frozen date + amount snapshot (versioned rules
  arrive with M15-01), and the monthly summary shows no row for a month without data.
- Rate cards (`/micro-business/rates`): effective-dated client billing rates and
  confidential internal loaded-cost rates, kept as separate change points — the most
  recent entry at or before the month wins, and a month before the first entry has no
  rate rather than a guessed default. Saving the same month corrects it; rates are never
  deleted and no stored amount is recomputed. Internal rates require the
  `read-internal-rates` permission (owner preset, adjustable by owner override in M18-01): without it the page never
  queries or renders them.
- Recurring business expenses (`/micro-business/expenses`): software renewals,
  contractors, insurance and planning reserves, with monthly, quarterly or yearly
  cadence. Due dates are computed on read from the start date — day-of-month clamped to
  the month's length, end date inclusive — so re-rendering can never duplicate an
  occurrence, and nothing is written to the budget. Every amount is a planning estimate:
  no payment is made and this is not tax advice. Definitions are created and deleted;
  no occurrence row exists to edit.
- Quotes (`/micro-business/estimates`, « Devis »): a real French quote editor. The
  seller block, the payment accounts and their default method, the logo (with a built-in
  default) and the default legal texts live in the workspace settings
  (`/micro-business/settings`); each quote copies them at creation, so later edits never
  rewrite an issued document. The number follows a configurable pattern (`{PREFIX}`,
  `{YYYY}`, `{MM}`, `{SEQ:n}`), allocated atomically in a transaction with an optional
  yearly reset and a manual override that can move the counter; totals are computed in
  integer cents, rounded once per line, with the VAT detail grouped by rate. The editor
  shows a live A4 preview of the same document the PDF route prints with Chromium; the
  printed footer numbers every page and long quotes repeat the table header without
  splitting a row. A quote selects one of the registered bank accounts and a payment
  method (transfer, card, cheque, cash, direct debit); the payment block prints the
  snapshot of both. Drafts autosave, and a JSON backup exports or imports the seller,
  payment accounts, clients, quotes and lines. The reference PDF and the real local
  seed stay in the gitignored `reference/`.
- Property events (real-estate, « Échéances et obligations »): taxes, insurance,
  maintenance, leases, inspections, loan deadlines and renovation tracked as dated
  reminders — kind, optional calendar date, status (planned, done, cancelled), notes and
  an optional **informational** amount. The due state is derived (upcoming, due today,
  overdue, done, cancelled, no date): an undated event is never overdue and no date is
  ever invented. The list filters by property and status, and create/edit/delete run
  through owner-scoped Server Actions. Saving an event never creates a transaction, and
  its amount is labelled « indicatif »: it never enters the property totals.
- Property calendar (`/real-estate/calendar`): the property events and the cashflow due
  dates in one view — a Monday-first month grid or a chronological list, filterable by
  property and status, with every entry linking to its property page. An entry without a
  date is never placed in a month: it appears in the list under « sans date ». Dates are
  calendar days (`DATE`) grouped in UTC, so the reader's time zone never moves an entry
  into another day or month; locale and time zone only affect how a heading is displayed.
- GitHub / GitLab connections: read-only adapters, encrypted tokens, manual
  synchronisation, project snapshots, and a small GitHub: open issues and pull
  requests counted per repository, an explorer with combinable filters (repository,
  type, assignee, label, milestone, state, text), an actionable **work queue**
  (unanswered issues, old pull requests, work without a milestone or a label, blocked
  work, milestones due soon or overdue — each item with its age and a link to the
  provider), milestones with their due dates and progress, bounded **activity
  metrics** (open pull requests, their median age, inactive repositories, open-milestone
  completion; open-to-merge time and issue throughput shown as unavailable),
  **repository health** indicators (inactive, issue backlog, overdue milestones, no
  description, no topics, no default branch — each with its rule and a link to the
  provider), and **CI status** (the latest GitHub Actions run of each workflow, most
  recent first, linked to GitHub; needs `actions:read` on the token). Issue and
  milestone requests are conditional (`ETag` / `Last-Modified`): an unchanged
  repository answers 304 and is not rewritten, and the page shows when each was
  checked versus changed. GitLab stays on project metadata, on purpose — pipelines
  included.
- Bank connections (M20-02/M20-03): read-only finAPI Access through a hosted Web Form
  2.0. Bank credentials and SCA never reach the application; an encrypted finAPI user
  identity and a single-use 30-minute state drive the lifecycle, with a
  server-to-server callback, a session-bound browser return, reauthorisation and
  revocation. The `/budget/bank` page shows the six connection states, the masked
  external accounts and maps each one to an existing or newly created internal account
  (one bank source per internal account, same currency, no conversion). Import is
  idempotent and insert-only: booked transactions only, external reference plus the
  CSV duplicate identity (date, normalised label, amount), tombstones for locally
  deleted rows, a per-connection run lock and persisted counters. Pending
  transactions are counted but never imported. Manual and scheduled runs share a
  four-updates-per-connection-per-day cap; a manual refresh has a 60-second cooldown.
  A 401/451 marks the connection « Réautorisation requise » and stops further runs.
  No full IBAN, BIC, holder identity or raw payload is stored; privacy, retention and
  revocation are documented in `docs/operations/bank-connections.md`.
- Global search (`/search`, with its field in the header of every page): one bounded  query across transactions, accounts, properties, projects, issues and milestones,
  grouped by type, with the `/` shortcut. Only the modules active in the workspace are
  searched, every read is owner-scoped, each type is limited to five rows (the page
  says when more exist and links to the module), and provider results come from the
  stored snapshots with their state stated — not connected, never synchronised, failed
  or stale — instead of being presented as current.
- Dashboard with indicators derived from real data — including the month's budget
  tracking, planned versus actual per currency and kind — distinguishing "no data",
  "not connected" and "synchronisation failed".

Not implemented yet:

- Cashflow entries cannot be edited or deleted from the interface yet
  (properties, loans, transactions, budgets, goals, recurring series, accounts and
  categories all can).
- A scheduler entry point for automatic synchronisation (the function exists and
  is idempotent; the trigger is not shipped).
- Bank synchronisation runs only when triggered: the « Synchroniser » action on
  `/budget/bank` (60-second cooldown) or `npm run bank:sync` called by an external
  scheduler. No cron/systemd unit is shipped, and the web process runs no loop. Each
  connection is capped at four finAPI updates per day; a 401/451 stops it until
  reauthorisation.
- Real-bank validation of the finAPI flow is pending a licensed production mandator;
  the sandbox test bank is the only validation so far.
- Payments, accounting, tax advice — permanently out of scope (the CSV import stays
  manual for accounts the bank connector does not cover).
- Document storage.

## Prerequisites

- Node.js 22 or later
- Docker, for the local PostgreSQL

## Quick start

```sh
# 1. Install dependencies (also generates the Prisma client)
npm install
npm run db:generate

# 2. Local configuration
cp .env.example .env
#    then fill AUTH_SECRET and INTEGRATION_ENCRYPTION_KEY:
#    openssl rand -base64 32

# 3. Start PostgreSQL and prepare the database
docker compose up -d --wait db
npm run db:migrate
npm run db:seed          # creates the owner and their personal workspace from SEED_* variables

# 4. Quote PDFs (used by the « Devis » tab)
npx playwright install chromium

# 5. Run
npm run dev              # http://localhost:3000
```

The quote seed is data-safe by design. `SEED_QUOTE_DEMO=true` seeds a fictitious demo
quote on CI or a throwaway database. On a workstation, the real reference document is
never committed: put its export in `reference/devis.local.json` (the folder is
gitignored and excluded from the Docker build) and `npm run db:seed` reads it. The
fictitious demo is not seeded when the real file is present, and an existing seller
setting is never overwritten by the seed.

Ports 3000 (application or proxy) and 5432 may already be used by another local project.
Use `PORT=3100 npm run dev`, set `APP_PORT` or `PROXY_PORT` (see
[The proxy and the address you browse](#the-proxy-and-the-address-you-browse)), and set
`POSTGRES_PORT` in `.env` (keeping `DATABASE_URL` consistent) when 5432 is taken.

### Full stack in containers

```sh
docker compose --profile full up -d --build
```

The `migrate` service applies pending migrations, then the `seed` service creates
the owner account from `SEED_OWNER_*`, or refreshes the name of the one that exists,
together with their personal workspace and its initial modules. Both exit; `app`
starts only once they succeeded, so a failed migration or a missing account never
boots a server. Inspect them with `docker compose --profile full logs migrate seed`.

The seed is idempotent and runs on every `up`. It writes `SEED_OWNER_PASSWORD` when
it creates the account, then leaves the stored hash alone: a password changed from
the **Compte** page survives a restart. To put the environment value back in force —
which is also how a forgotten password is replaced — set
`SEED_OWNER_FORCE_PASSWORD=true` and run `up -d` again, or run that step alone with
`docker compose --profile full run --rm seed`. The seed prints which of the two it
did.

`SEED_WORKSPACE_MODULES` chooses the modules enabled in the personal workspace on
first seed (default `budget,real-estate,development`, see the keys in
[`src/modules/catalog/catalog.ts`](src/modules/catalog/catalog.ts)). The seed only
adds missing module rows: a module the owner disabled from `/modules` stays disabled,
and an existing deployment needs no re-seed. `npm run db:verify-seed` checks the rows
a fresh seed must produce, including that a second run created no duplicate.

Without a profile, `docker compose up -d` starts PostgreSQL only.

The Prisma CLI stays out of the application image: it is a dev dependency
weighing about 210 MB with its engines, and it is not traced into the standalone
server output. Migrations and the seed run from the dedicated `db-tools` stage
(see `Dockerfile`), which also has the `tsx` runner and the source modules the
seed imports.

### Changing the password

The **Compte** page (`/account`) shows the owner's address and name, and changes the
password. Three rules are enforced on the server, not in the interface:

- The current password is required and verified with bcrypt before anything is
  written, so an open session alone cannot lock the owner out of their own data.
- The new password must be at least 12 characters, and at most 72 bytes: bcrypt reads
  no more than 72 bytes, so a longer one would quietly open the same account as its
  own first 72 bytes. An accented letter counts for two bytes.
- A successful change signs **every** session out, this one included. Session tokens
  carry a fingerprint of the password hash they were issued for, and `getSessionUser`
  compares it with the stored row, so a change made on one device also disconnects the
  others. Tokens issued before this check existed are refused once and require one
  sign-in.

Because the password then differs from `SEED_OWNER_PASSWORD`, the seed no longer
overwrites an existing hash — see the note above. A forgotten password is replaced
from the server, with `SEED_OWNER_FORCE_PASSWORD=true`; there is no self-service
recovery, on purpose.

### The proxy and the address you browse

The `full` stack can put a small reverse proxy in front of the application: it is the
front door, and the address to type is the origin described by `APP_HOST`, published on
`PROXY_PORT`. The proxy comes from `compose.override.yaml`, which Docker Compose loads
automatically; without that file, the application port is published directly
(`APP_BIND_HOST:APP_PORT`), as after the hotfix that removed the proxy.

`.env.example` describes `http://localhost:3000` / `3000`, which works for direct access
and through the proxy. To use the origin the override falls back to when the variables
are unset, set all three to `http://dashboard.localhost:8888` / `8888`.

```sh
# AUTH_URL, APP_HOST and PROXY_PORT must describe one single origin in .env
docker compose --profile full up -d --build
```

Remove or rename `compose.override.yaml` to go back to direct access.

Three variables describe that single origin, and they are not independent. A mismatch
is invisible in `docker compose ps`: it only shows up in the browser.

- `PROXY_PORT` is the port published on the host: `3000` in `.env.example`, and the
  fallback when the variable is unset is `8888`.
- `APP_HOST` is the site address the proxy answers for. It carries the same port,
  because Caddy listens on the port of its site address.
- `AUTH_URL` is the origin the application is told to use for absolute URLs, the
  sign-in callback in particular.

Without the override, the application is published on `APP_BIND_HOST:APP_PORT` (3000 by
default). With it, the app is no longer published at all: the proxy is the only entry
point, and the app is reachable from the Compose network with `docker compose exec app`.

`APP_HOST` also decides the scheme. `http://dashboard.localhost:8888` serves plain
HTTP, which is what you want locally: there is no certificate to install. A bare
hostname (`APP_HOST=dashboard.example.com`) makes the same file serve HTTPS with an
automatically obtained certificate, which is what you want on a server — set
`PROXY_PORT=80` (or `443`) there, so the URL needs no port.

The default needs no hosts entry: `.localhost` and its subdomains are reserved for
loopback (RFC 6761), and current browsers and `curl` resolve them to this machine on
their own. Any other name does need one:

```sh
echo "127.0.0.1 budget.etib.test" | sudo tee -a /etc/hosts
# then set APP_HOST=http://budget.etib.test:8888 and AUTH_URL=http://budget.etib.test:8888
```

Two failure modes are worth recognising, because neither looks like an error:

- A name the proxy was not configured for gets an **empty page**, not a 404. A blank
  tab normally means the address you typed and `APP_HOST` differ: typing
  `localhost:8888` against an `APP_HOST` of `dashboard.localhost:8888` is exactly this,
  because the two are different hosts, not two spellings of one.
- A mismatched `AUTH_URL` signs you in on a different origin than the one you typed,
  because the session cookie belongs to a single host.

Three reasons to go through the proxy rather than publishing the application directly:

- **Auth.js needs to be told its public origin.** The standalone server otherwise
  derives absolute URLs from its own container identity and internal port
  (`http://<container-id>:3000`), which no browser can reach: the sign-in callback
  would point there. `AUTH_URL` is what makes that origin explicit.
- **Cookies are per host**, so a session opened on one host is not shared with another.
  Pick one origin and stay on it: `AUTH_URL` and the address you type must match, or you
  will be signed in on one and unknown on the other. Cookies ignore the port, so
  `dashboard.localhost` and `dashboard.localhost:8888` would share a session: changing
  the port alone never signs you out, changing the host does.
- The proxy also keeps `Host` and `Origin` aligned, which is what the Server Actions
  check before accepting a form submission.

Why these names: `.localhost` (RFC 6761) and `.test` (RFC 2606) are both reserved and
can never resolve publicly — unlike `.local`, which is mDNS territory, or an invented
name that could exist one day. `.localhost` has the advantage of needing no
configuration at all, which is why it is the name documented for the hostname
alternative.

The proxy belongs to the `full` profile, so it starts and stops with the application:

```sh
docker compose --profile full logs proxy
docker compose --profile full ps
docker compose --profile full down
```

It used to live in a profile of its own, which meant a forgotten flag left the front
door refusing connections while `app` and `db` looked healthy — the proxy depends on
`app`, so the two belong together. `docker compose up -d` with no profile still starts
PostgreSQL only.

Publishing the proxy port is now part of the full stack. Set `PROXY_PORT` if something
else already holds it.

## Environment variables

`.env.example` lists every variable with a comment; copy it to `.env` and replace
the fictitious values. The ones that matter most:

| Variable | Role |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Server only. |
| `AUTH_SECRET` | Signs the session JWT; 32 characters minimum (`openssl rand -base64 32`). |
| `INTEGRATION_ENCRYPTION_KEY` | AES-256-GCM key protecting provider tokens at rest: 32 bytes, base64 encoded. It also protects the finAPI user identity. |
| `FINAPI_CLIENT_ID`, `FINAPI_CLIENT_SECRET` | finAPI app-client credentials. Leave every `FINAPI_*` variable unset to disable the bank feature. |
| `FINAPI_BASE_URL` | finAPI Access origin, HTTPS only (`https://sandbox.finapi.io` or `https://live.finapi.io`). |
| `FINAPI_WEB_FORM_BASE_URL` | Hosted Web Form origin; optional for the two known finAPI hosts, required for a proxy or custom host. |
| `FINAPI_REDIRECT_URL` | Public server-to-server bank callback; the single-use state is appended per attempt. |
| `FINAPI_WEB_FORM_REDIRECT` | `false` for an `UNLICENSED` finAPI mandator that refuses `redirectUrl`; the hosted form then finalises through the callback only. |
| `AUTH_URL` | The public origin, needed behind the proxy. It must equal the address you browse — see [The proxy and the address you browse](#the-proxy-and-the-address-you-browse). |
| `AUTH_TRUST_HOST` | Auth.js host trust; the compose stack sets `true`. |
| `SEED_OWNER_EMAIL`, `SEED_OWNER_PASSWORD`, `SEED_OWNER_NAME` | Create the initial account. Other accounts join through an invitation; there is no public sign-up. |
| `SEED_OWNER_FORCE_PASSWORD` | `true` overwrites the stored hash with `SEED_OWNER_PASSWORD`; left unset, a password changed from the Compte page is kept. |
| `SEED_WORKSPACE_MODULES` | Comma-separated module keys enabled in the personal workspace on first seed (`budget,real-estate,development` by default). Missing prerequisites are refused. |
| `NEXT_PUBLIC_DEFAULT_CURRENCY`, `NEXT_PUBLIC_DEFAULT_TIME_ZONE` | Interface defaults (`EUR`, `Europe/Paris`); the only variables shipped to the browser. |
| `APP_BIND_HOST`, `APP_PORT` | Host interface and port published by the Compose application (`0.0.0.0:3000` by default). Use `APP_BIND_HOST=127.0.0.1` for local-only access. |
| `APP_HOST`, `PROXY_PORT` | Address and host port served by the proxy when that proxy is enabled. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` | Credentials and host port of the local PostgreSQL container. |

The server-only variables are validated by `src/lib/env.ts` on first use: a missing
secret fails loudly with the variable names instead of surfacing later as an obscure
error. `NEXT_PUBLIC_*` values are inlined into the client bundle at build time, so a
secret must never be added to that block.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Development server |
| `npm run build` / `npm start` | Production build and server |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run test` | Unit tests (Vitest) |
| `npm run test:watch` | Unit tests in watch mode |
| `npm run test:db` | PostgreSQL-backed destructive-maintenance tests (`RUN_DATABASE_TESTS=1`; requires migrated database) |
| `npm run db:generate` | Generate the Prisma client into `src/generated/prisma` (required before typecheck, tests or build) |
| `npm run db:migrate` | Create and apply a migration (development) |
| `npm run db:deploy` | Apply pending migrations (deployment) |
| `npm run db:seed` | Create the owner, their personal workspace and initial modules, or refresh the owner name (the stored password is kept); seed the quotes from `reference/devis.local.json` when present, or the fictitious demo with `SEED_QUOTE_DEMO=true` |
| `npm run db:verify-seed` | Check a fresh or throwaway database has one owner, one personal `OWNER` workspace and the selected modules, after running the seed twice |
| `npm run db:cleanup` | Run the retention job across all data classes (see Retention below). `-- --dry-run` counts without deleting; `-- --include-financial` allows financial-record purging when the owner set a window |
| `npm run audit:operation -- backup.run SUCCESS` | Record an operator backup/restore in the audit trail |
| `npm run bank:sync` | One bounded scheduled bank pass: connections not attempted today, run sequentially. Wire it to cron/systemd at most once a day |
| `npm run db:studio` | Browse the database |

## Project structure

```text
src/
  app/                 # pages, layouts, Route Handlers, Server Actions
  components/          # interface components
  modules/             # business rules, per module
    identity/ budget/ real-estate/ integrations/ alerts/ ai-costs/ audit/ privacy/ retention/ catalog/ search/ dashboard/
  lib/                 # database, configuration, cross-cutting utilities
  jobs/                # synchronisation tasks run server-side
  generated/prisma/    # generated client, not committed
prisma/                # schema, migrations, seed
infra/backups/         # backup and restore scripts
docs/                  # architecture and decisions
compose.yaml
```

## Conventions worth knowing

- Money uses exact decimals, never floats. Negative amounts are outflows.
- A transfer counts as a real movement: the monthly balance **includes** it, on the side its
  sign puts it (negative → expenses, positive → income), and its volume is shown separately
  as a subset. Every indicator definition is documented in
  `docs/architecture/overview.md`.
- Operation dates are calendar days; instants are stored in UTC.
- Secrets stay server-side. `.env` is git-ignored; only `.env.example` is
  versioned, with fictitious values.
- Provider tokens are encrypted with AES-256-GCM before being stored.
- Amounts are typed with a sign: a rent is `900,00`, a charge is `-45,90`. A
  positive amount on an expense is a reimbursement. The amount is read in the
  currency of its account, which is never asked for twice.
- A property cashflow is either a typed amount **or** a link to a transaction,
  never both: otherwise the same money would be counted twice.
- A currency conversion uses a stored **rate snapshot** (exact rate, its source and its
  date), never a live feed or a guessed rate. The original amount and currency are kept,
  the converted figure references the snapshot it used, and recording a newer rate never
  changes a value already computed. Without a rate for the pair and the day, the amount
  stays unknown rather than being converted implicitly.
- The write forms validate in the browser with zod (react-hook-form) and the
  Server Action validates the same payload again before touching the database.

## Synchronisation

One run can be triggered from the integrations page. Automatic scheduling is not
wired yet: the repository deliberately ships no cron unit or platform job, only
the idempotent functions in `src/jobs/sync.ts` that such a trigger should call.

A run is idempotent: replaying it updates snapshots instead of duplicating them.
Nothing is written when a run fails halfway, and the previous successful
synchronisation is kept for display.

Every attempt is recorded as a `SyncRun` row: status (`SUCCESS`, `PARTIAL` or
`FAILED`), counters, duration, retries and a safe error code. The integrations page
shows the latest run per connection and a bounded history, and the dashboard flags a
connection whose last success is older than 24 hours. A partial run names the
repositories it did not read — their data is unknown, never zero.

Transient failures (network errors, HTTP 429, HTTP 5xx, a spent GitHub quota) are
retried with bounded backoff; authentication, permission and not-found refusals are
final. The number of retries is kept on the run.

Bank synchronisation is a separate job (M20-04/M20-05). `npm run bank:sync` processes
at most 100 eligible connections one at a time, skips any connection already attempted
today (UTC), and prints a JSON summary of statuses and counters. It is idempotent and
safe to re-run; a manual « Synchroniser » on `/budget/bank` shares the provider limits:
a 60-second cooldown and at most four updates per connection per UTC day. A 401/451
marks the connection « Réautorisation requise » and stops further runs until the owner
reauthorises. The command must be called by an external scheduler; the web process
never runs a loop. The operator procedure is
[`docs/operations/bank-connections.md`](docs/operations/bank-connections.md).

Run history is kept for 90 days (`SYNC_RUN_RETENTION_DAYS`), except the most recent
successful run of each connection, delivery history for 395 days, agent-run metadata
for 365 days, captured prompts/completions for 30 days, AI cost lines and cost entries
for 3650 days, Copilot aggregates for 365 days, and audit events for 365 days
(`AUDIT_RETENTION_DAYS`, never below 365). Financial records (transactions, budgets)
are never purged by default; transactions linked to a property cashflow are kept, and
purged bank imports leave a `BankIgnoredTransaction` tombstone so the next sync does not
re-import them. A purged subscription cost entry keeps its `AiSubscriptionRenewal` marker
(with a null link) so the renewal is not booked again. Windows can be overridden per workspace by the owner on
`/privacy`. `npm run db:cleanup` applies every policy (workspace by workspace,
idempotent, audited as `retention.purge`); nothing schedules it. Use
`npm run db:cleanup -- --dry-run` to preview counts without deleting or auditing, and
`npm run db:cleanup -- --include-financial` to apply an owner-set financial window.
Provider current-state snapshots are not history: a run replaces them, and closed
issues leave the list, so they are not subject to this retention.

## Tests and CI

`npm run test` runs the unit tests once (Vitest); `npm run test:watch` keeps them
running. No unit test connects to a database or performs a real network call: business
rules are called directly, provider adapters receive an injected fake `fetch`, and
the action-level tests mock their modules. `npm run test:db` runs the guarded
real-PostgreSQL suite after migrations (`RUN_DATABASE_TESTS=1`) to verify retention
purges, tombstones, subscription renewal markers and connector deletion cascades. They
cover what is expensive to get
wrong: money and date handling, monthly totals (transfers counted by sign, refunds,
currencies), CSV escaping and formula neutralisation, the export routes and the umbrella
selector (filters and their boundaries, invalid windows, empty files, bounded reads,
truncation header, owner scoping, audit entries), the audit metadata redaction and its
append-only invariant, the audit entries written by transaction, password, module and
synchronisation actions (including denials that write nothing), the password policy
and the session guard, retention boundaries, provider failure cases, issue filters and
milestones.

`.github/workflows/ci.yml` runs on every push to `main` and every pull request:
install, generate the Prisma client, lint, type check, unit tests, apply the
migrations on a fresh PostgreSQL service container, run the destructive-maintenance
database tests, seed, then build. The secrets it uses are fictitious values that only
let the build run.

## Operations

Operational runbooks live in [`docs/operations/`](docs/operations/README.md): local
setup, migration deployment, backup and restore, provider token rotation, failed
synchronisation recovery, smoke verification and production diagnostics. They use the
repository's own scripts and fictitious values only.

## Before production

- Configure HTTPS through a reverse proxy; keep PostgreSQL off the public
  network.
- Provide real secrets through the environment, never through an image layer.
- Schedule `infra/backups/backup.sh`, store backups encrypted off the host, and
  run `infra/backups/verify.sh` on each one. The full procedure, including a restore
  rehearsal and a recovery sequence, is in
  [`docs/operations/backup-restore.md`](docs/operations/backup-restore.md); script
  internals are in `infra/backups/README.md`.
- Apply migrations and create the owner before the application starts: the
  `migrate` and `seed` services do both, or run them alone with
  `docker compose --profile full run --rm migrate` / `run --rm seed`. The seed also
  creates the personal workspace and its initial module set.
- `SEED_OWNER_PASSWORD` is written when the seed creates the account, or when
  `SEED_OWNER_FORCE_PASSWORD=true`: a password changed from the Compte page survives
  a restart or a redeploy. Keep the value out of the image; rotate it by editing
  `.env` and forcing one seed run.

## License

Released into the public domain — see `LICENSE`.
