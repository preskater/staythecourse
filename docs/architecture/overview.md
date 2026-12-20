# Architecture

Personal steering dashboard: software projects, GitHub/GitLab activity,
real-estate assets and a personal budget. One application, one server, one
database — a modular monolith, deliberately.

## Modules

Business rules live in `src/modules/<module>`, not in pages or Route Handlers.
Each module exposes a `domain.ts` (types and rules, no I/O), a `repository.ts`
(database access scoped to the owner) and, when the module has an interface,
the pages that consume it.

| Module | Responsibility | Key files |
| --- | --- | --- |
| `identity` | Accounts, workspace memberships (roles `OWNER`, `ADMIN`, `MEMBER`, `VIEWER`) and their permission presets, plus invitations and the membership lifecycle (invite, accept, revoke, remove, transfer ownership). No public sign-up: the seed creates the first account and its personal workspace; a valid single-use invitation creates the others. | `repository.ts`, `workspace.ts`, `permissions.ts`, `invitations.ts` |
| `catalog` | Module catalog (stable keys, prerequisites, configuration schemas) and per-workspace activation. Navigation and the module guards read from it. | `catalog.ts`, `repository.ts` |
| `budget` | Accounts, categories, transactions, monthly budgets, budget follow-up, salary simulation, recurring forecasts, financial goals, the savings threshold and monthly aggregation. | `domain.ts`, `totals.ts`, `salary.ts`, `report.ts`, `recurrence.ts`, `goals.ts`, `savings.ts`, `transactions.ts`, `repository.ts` |
| `loans` | Workspace loan registry, rendered as the budget page's Prêts tab: purpose, lender, principal, rate, term, interest-only deferral, insurance and a manual balance snapshot. Its instalments are projected month by month from the recorded terms (`schedule.ts`) and feed the « Prévisions » tab as read-only échéances. Exact decimals, one currency per loan, no conversion, no stored amortisation schedule (M21-02), no account link (M21-03) and no provider call. Archived loans stay in history but leave selection forms; they still appear in the forecast while payments remain due. | `domain.ts`, `schedule.ts`, `repository.ts`, `service.ts` |
| `real-estate` | Properties, cashflow entries, due dates, the double-counting rule, financing, property events and property indicators. | `domain.ts`, `events.ts`, `kpis.ts`, `repository.ts` |
| `micro-business` | Clients and projects of a commercial workspace: billing model, status, reference currency, key dates, archive/restore. Revenue documents (invoices, credit notes) and their settling movements (payments, refunds, write-offs), with the derived statement per invoice.  Repository-to-project mappings (M14-01, `mapping.ts`): a repository, label, milestone, branch or folder resolves to one project, most specific level first (folder → branch → label → milestone → repository, longest folder wins); two projects at the deciding level is "ambiguous" and goes to the review queue of `/micro-business/mapping`, like unmapped activity — never attributed by guess. Billing provider import (M16-02, `billing-connections.ts`, `billing-import.ts`, `billing.repository.ts`): Stripe read-only restricted key tested before encrypted storage (AES-256-GCM), revoked by erasing the ciphertext; customers, invoices with all lines and credit notes, payments and refunds stored as provider snapshots upserted by `(connectionId, externalId)`, separate from `RevenueDocument` until project matching (M16-03). Invoice metadata stays server-side; credit notes are `CREDIT_NOTE` documents naming the invoice they reduce; refunds are positive magnitudes. Reconciliation compares stored succeeded payments minus succeeded refunds per currency with Stripe balance transactions of types `charge`/`refund` for the same creation window (tolerance 0.01), `INCOMPLETE` when either side was cut. Invoice-to-project matching (M16-03, `billing-matching.ts`, `billing-matching.repository.ts`): an imported document whose metadata `project_ref` equals a project's `billingReference` exactly is auto-assigned (`METADATA_MATCH`, archived projects included); a credit note follows its assigned parent invoice (`PARENT_INVOICE`); everything else is reviewed on `/micro-business/matching` with deterministic ranked suggestions (normalised client name exact +50, project name phrase in invoice lines +30, matching currency +10, issue day inside project dates +10; HIGH ≥ 70, MEDIUM ≥ 40; archived and non-billable projects excluded). Confirm and dismiss require a manager, record append-only decisions with their basis, are audited (`billing_match.*`), and suggestions never auto-commit. Cash forecast (M16-04, `cash-forecast.ts`, `cash-forecast.repository.ts`): 90-day horizon in three 30-day buckets (J0–J29, J30–J59, J60–J89), per currency, never converted. Constated inflows are outstanding manual invoices and imported `OPEN` invoices (imported due instants become calendar days in the workspace time zone; a missing due date is listed separately, never dropped). Estimated inflows are accepted quotes TTC at issue date + signed term; estimated outflows are recurring `BusinessExpense` occurrences (expense, obligation, reserve). Best collects at due date with signed work; Base shifts invoices by the base delay with signed work; Worst shifts by the worst delay without signed work. Delays come from fully paid manual invoices (mean/max, at least 3 samples) or explicit URL assumptions (`term`, `base`, `worst`; invalid values ignored with a notice); otherwise labelled defaults (30/30/60 days) apply. Page `/micro-business/treasury`; no bank balance is read; warnings flag manual+imported invoice coexistence and accepted quotes possibly already invoiced; assumptions are reproducible links, not persisted. Cash alerts (M16-05, `alerts.ts`): `OVERDUE_INVOICE` (manual/imported outstanding past due beyond grace), `PAYMENT_DELAY_PATTERN` (rounded mean delay of ≥ 3 settled manual invoices), `CLIENT_CONCENTRATION` (largest known client's share of outstanding receivables per currency, ≥ 2 clients, unknown clients excluded), `RUNWAY_DETERIORATION` (BASE 90-day coverage days below threshold, no bank balance), `UPCOMING_OBLIGATION` (recurring charge/obligation/reserve occurrences within the look-ahead window); all use the shared alert lifecycle/fingerprints and stay quiet on missing data. Unbilled completed work (M15-05, `unbilled.ts`, `unbilled.repository.ts`, `unbilled.service.ts`): merged pull requests of the last 12 calendar months resolved to billable projects (M14-01) whose month has no manual invoice of the project issued in the same calendar month; page `/micro-business/unbilled` (« À facturer ») with evidence, link-invoice / dismiss-with-reason / saved draft-billing-action decisions appended to `UnbilledWorkDecision` (latest wins, audited, no auto-invoicing). | `domain.ts`, `revenue.ts`, `mapping.ts`, `mapping.repository.ts`, `billing-connections.ts`, `billing-import.ts`, `billing.repository.ts`, `billing-matching.ts`, `billing-matching.repository.ts`, `cash-forecast.ts`, `cash-forecast.repository.ts`, `alerts.ts`, `unbilled.ts`, `unbilled.repository.ts`, `unbilled.service.ts`, `repository.ts` |
| `ai-costs` | Exact cost entries (amount, currency, mandatory actuality, immutable source reference, billing period), their allocation across project/client/repository/developer/agent/issue/PR/environment/tag dimensions, and frozen exchange-rate snapshots used to normalise an amount into another currency (M9-04). Conservation is exact in cents; finalized entries are immutable. No provider call yet. | `domain.ts`, `actuality.ts`, `source.ts`, `money.ts`, `amount.ts`, `dimensions.ts`, `allocation.ts`, `ledger.ts`, `exchange.ts`, `overview.ts`, `explorer.ts`, `repository.ts` |
| `profitability` | Project profitability (M15-01): one pure, versioned calculation (`rules.ts`, rules `v1`) of recognised revenue, direct cost, overhead spread by revenue, contribution margin and project result, per currency, never converted. Every result carries its rule version; costs are attributed once (allocations first, remainder to the entry's project) and conserve per currency. `service.ts` is the single entry point and requires `read-internal-rates`. Forecast at completion (M15-02, `forecast.ts`): a second pure, versioned calculation (`v1`) adding the observed direct cost to date, the estimated remaining work (latest manual estimate, else a 90-day burn projection with at least 14 days of data, else insufficient — never zero), and recurring engagements (subscription renewals and recurring business expenses to the project end date, prorated on recognised revenue; unallocated share shown per currency); the total is unknown when a segment is insufficient. Manual estimates (`ProjectEstimate`) and total overrides (`ProjectForecastOverride`, revocable, rationale and actor kept) are append-only and audited. Page `/micro-business/forecast` (« Coût final »). Project economics (M15-03, `economics.ts`, `economics.service.ts`): one page per project at `/micro-business/projects/[id]` — revenue (issued, recognised, collected, outstanding), direct and allocated costs, margin, forecast at completion, estimate variance (implied EAC), drill-down to documents, attributed cost entries, matched imported invoices listed for reference only, and delivery activity (mapped repositories, time entries); confidential fields are read and rendered only with `read-internal-rates`, others see « Indisponible ». | `rules.ts`, `repository.ts`, `service.ts`, `forecast.ts`, `forecast.repository.ts`, `forecast.service.ts`, `economics.ts`, `economics.repository.ts`, `economics.service.ts` |
| `integrations` | Read-only GitHub and GitLab connections, provider adapters, snapshots, GitHub delivery history (M14-02). | `domain.ts`, `adapter.ts`, `github.ts`, `github-delivery.ts`, `github-delivery.query.ts`, `gitlab.ts`, `repository.ts` |
| `bank` | Read-only bank connections through finAPI Access and hosted Web Form 2.0 (M20-02 to M20-06): client and user tokens, connection lifecycle, single-use authorisation state, revocation, workspace-scoped account links, an idempotent insert-only transaction import with tombstones, an atomic per-connection run lock, manual/scheduled triggers with provider limits and persisted counters. No bank credential or full IBAN is stored; personal workspaces are owner-only. Scheduling is an external job. | `config.ts`, `finapi-client.ts`, `domain.ts`, `connection-service.ts`, `sync.ts`, `repository.ts` |
| `alerts` | Deterministic warning engine: rule configuration, one bounded evaluation pass, episode lifecycle (fingerprint suppression, dismissal). Rules sit next to their data: `budget/alerts.ts`, `integrations/alerts.ts`, `real-estate/alerts.ts`. | `domain.ts`, `lifecycle.ts`, `refresh.ts`, `repository.ts` |
| `search` | Global search across the owner's own entities and provider snapshots, one bounded and grouped result set per query. | `domain.ts`, `repository.ts` |
| `dashboard` | Read-only aggregation for the home page, plus the situation summary exported as Markdown. | `queries.ts`, `summary.ts`, `summary-markdown.ts` |
| `audit` | Append-only trail of security-sensitive and data-changing actions: authentication, credentials, ledger writes, rates, modules, integrations, exports and operator procedures. Codes, references, counts and calendar days only. | `domain.ts`, `repository.ts` |

Cross-cutting code sits in `src/lib` (`db`, `env`, `money`, `dates`, `csv`,
`markdown`, `crypto`, `auth`). Background work sits in `src/jobs` and is triggered from
outside the web process.

## Request flow

```mermaid
flowchart LR
  B[Browser] --> P[proxy.ts<br/>redirect if no session]
  P --> Y[Page / Route Handler / Server Action]
  Y --> G["requireUser() / requirePermission() / requireModule() / requireApiAccess()"]
  G --> M[Module: business rules]
  M --> R[repository.ts]
  R --> D[(PostgreSQL)]
```

Two checks, one authority. The proxy only improves the user experience; the
real authorisation check is `requireUser()` (pages), `requirePermission()` and
`requireModule()` (Server Actions) or `requireApiAccess()` (Route Handlers),
executed on the server for every request. Route Handlers answer `401` with a JSON
body rather than redirecting, which is why API routes are excluded from the proxy
matcher.

### Roles and permissions (M7-05)

A membership carries one of four presets. `src/modules/identity/permissions.ts` is the
only matrix; the guards compose it with the session and the active workspace.

| Role | read | write | export | manage-modules | manage-members |
| --- | --- | --- | --- | --- | --- |
| `OWNER` | yes | yes | yes | yes | yes |
| `ADMIN` | yes | yes | yes | yes | yes |
| `MEMBER` | yes | yes | yes | no | no |
| `VIEWER` | yes | no | no | no | no |

- **Deny-by-default.** A permission absent from a preset is refused; an unknown role or
  permission is refused too. `getSessionUser` requires `read`, and `requireModule` takes
  the permission explicitly — there is no default that a new action could inherit by
  omission.
- **Writes.** Every mutating Server Action on workspace data calls
  `requireModule(key, "write")` (or `requirePermission("write")` for alerts, which has no
  catalog module). A viewer's forged POST therefore reaches no repository call. Module
  settings check `hasPermission(role, "manage-modules")`; the account page's own
  password and session actions ask only for the session, since they touch the caller's
  credentials and no workspace data. The only read-only action, `simulateExpenseAction`,
  asks for `read`.
- **Exports.** Every CSV export goes through `serveCsvExport` in
  `lib/export-route.ts` (the per-entity handlers and the umbrella `/api/export`), which
  calls `requireApiAccess("export", …)` before any read: `401` when signed out, `404`
  when the module is disabled, `403` with `{"error":"forbidden"}` when the role lacks
  `export`. The audit entry is written only after the permission check.
- **Member management.** `canRemoveMember` and `canChangeMemberRole` never let an admin
  (or anyone else) remove or demote an owner, and nobody grants `OWNER` through this
  path. Invitations, role changes, removals and ownership transfers are audited;
  ownership moves only through the explicit, owner-only transfer action (M8-01).
- **Server-side only.** Pages may hide a control for comfort, but no component decides
  access: the role is read from the session's membership on every request.

### Bank connections (M20-02)

`bank` is separate from `integrations`: finAPI is an AIS provider, and its hosted Web
Form owns the bank credentials and the SCA. A `BankConnection` is workspace-scoped; its
`BankIdentity` holds the application-managed finAPI user credentials, encrypted with
`INTEGRATION_ENCRYPTION_KEY`. A `BankAuthorizationState` is an unguessable single-use
token bound to the session, user, workspace and connection, valid for 30 minutes, and
carried in both the server callback URL and the browser return URL.

- `POST /api/bank/callback` is server-to-server and has no session: the state and the
  matching `webFormId` authenticate it, and it always answers an empty `204`.
- `GET /api/bank/return` requires a session, consumes the state atomically and redirects
  to a fixed path; a `returnTo` parameter is ignored.
- `startBankConnectionAction`, `reauthorizeBankConnectionAction` and
  `disconnectBankConnectionAction` start from `requireModule("budget", "write")`.
- Disconnect revokes at finAPI, deletes the identity and keeps local transactions. The
  operator procedure is [Bank connections](../operations/bank-connections.md).

Account mapping (M20-03): `/budget/bank` reads the external accounts with the user
token and shows only a masked identifier (last four characters) and the currency. A
`BankAccountLink` maps one external account to one internal account: the internal
account is unique (one bank source), its currency must equal the external one, and an
archived account is refused. Unmapping deletes the link only; imported transactions,
once M20-04 exists, stay on the internal account.

The bank feature is owner-only in a personal workspace, stores no full IBAN, BIC,
holder identity or raw payload, and the sync job is an external, bounded pass (at most
once a day, four provider updates per connection per UTC day, manual cooldown). The
privacy, retention, revocation and rollback procedure is in
[Bank connections](../operations/bank-connections.md).

### Write path

Writes go through Server Actions, never through a Route Handler:

```mermaid
flowchart LR
  F["Form (client)<br/>react-hook-form + zod"] -->|values| A["Server Action<br/>requireModule(key, "write") first"]
  A --> V["Module schema,<br/>re-validated"]
  V --> O["Owner-scoped lookups<br/>findAccount / findProperty"]
  O --> R[repository.ts]
  R --> D[(PostgreSQL)]
```

- The form validates in the browser for comfort; the action validates again with
  the same schema, because a request body can always be replayed by hand.
- Every identifier sent by the browser (account, category, property, transaction)
  is looked up with the owner's id: a foreign identifier is simply not found.
- The action answers `ok`, `invalid` or `error`. `invalid` carries per-field
  messages; `error` is generic and logs only the error type, never a payload.
- A transaction takes its currency from its account, and a linked cashflow entry
  takes it from its transaction. The browser never picks a currency that could
  contradict the row it belongs to.
- After a write, the action revalidates the affected paths (`/budget`,
  `/real-estate`, `/dashboard`); nothing is cached across owners.

### Quick actions (UX-02)

Convenience paths reuse the write path above; none of them is a second one.

- **Quick entry**: the dashboard's « Nouvelle opération » card renders the budget
  page's own `TransactionForm` — same `transactionFormSchema`, same
  `createTransactionAction`, same `keepValues` behaviour and feedback.
  `quick-transaction-card.test.ts` checks the schema it resolves with.
- **Filter shortcuts**: links above the budget filters, built by
  `buildFilterShortcuts` on the query parameters the filter form already submits. A
  preset (« Non pointées », « Dépenses », « Recettes ») replaces the filters and keeps
  the month; a period (« Mois en cours », « Mois précédent », « Tous les mois ») keeps
  the filters and changes the window.
- **Keyboard**: `n` focuses the label of the page's creation form, `/` the « Libellé
  contient » search. Targets carry `data-shortcut`; keys typed in a field or with
  Ctrl, Cmd or Alt are ignored, and a page without the target ignores the key. The
  shortcuts only move the focus, they never submit. When a page has no local search
  field, `/` falls back to the header's global search (`SHORTCUT_FALLBACKS`).

### Global search (UX-01)

One GET form in the header of every private page, plus its `/search` page: the query is
read on the server, never in the browser.

- **Scope follows the modules.** `searchableKinds` maps each kind to its module
  (`budget` → transactions and accounts, `real-estate` → properties, `development` →
  projects, issues, milestones); a disabled module is not searched at all.
- **Every read is owner-scoped**: `workspaceId` on the owner's own rows, and
  `connection: { workspaceId }` on provider snapshots. No provider is contacted per
  query: results come from the stored snapshots (DR-02).
- **Bounded, not paginated.** Each kind reads `limit + 1` rows and returns at most the
  limit, so "more results exist" costs one row rather than a count query per kind. The
  page states the bound and links to the module (`/budget?all=1&q=…` for a text search).
- **States stay distinct**: no result, provider not connected, never synchronised, and
  a failed or stale synchronisation each read differently. A stale snapshot is labelled
  as such instead of being shown as current.
- `normalizeSearchQuery` trims and collapses whitespace, requires two characters and
  truncates a long paste; nothing is read for a shorter query.

### Deletion

A transaction can be removed from the budget table, after a confirmation step that
names the line. There is no bin: the row is gone, which is why the confirmation is a
step of its own rather than a single click.

A transaction linked to a property cashflow is **refused**, with the property named.
The relation is declared `onDelete: SetNull`, so the database would otherwise null the
link and leave the cashflow with neither a transaction nor an amount — the one state
`resolveCashflowAmount` throws on, which would break that owner's property totals for
a row they can no longer see. Refusing is louder and safer than a cascade nobody
asked for: a cascade here would silently change what a property is worth.

## Data conventions

- **Amounts** are exact decimals (`numeric(18, 2)`), never floating point. The
  sign is meaningful: an outflow is negative. A refund is a positive amount on
  an `EXPENSE` transaction.
- **Instants** (creation, update, synchronisation) are `timestamptz` in UTC and
  displayed in the time zone configured for the interface.
- **Operation dates** are calendar days (`DATE`), with no time and no time zone.
  Monthly aggregations bucket on them, so no offset can move a line into a
  neighbouring month. The end-of-month bound is exclusive.
- **Currencies** are stored per row. A total is always computed per currency;
  mixing currencies raises an error instead of inventing an exchange rate.
- **Clients and projects** belong to one workspace. A project's `billingModel` is an
  explicit enum, never inferred: `billingBehaviour` marks `FIXED_PRICE`,
  `TIME_AND_MATERIALS` and `RETAINER` as billable — they are where revenue will be
  recognised — and `INTERNAL` and `NON_BILLABLE` as producing none. A billable project
  requires a client; the other two may go without one. `currency` is the project's own
  reference currency and is never converted. `status` (`ACTIVE`/`COMPLETED`) is the
  owner's decision, while `archivedAt` is a separate reversible stamp: archiving writes
  no other column, so an archived client or project keeps its details, its dates and its
  links, and restoring only clears the stamp. Names are unique per workspace, archived
  rows included. Only `OWNER` and `ADMIN` write these records; every member reads them.
- **Cost ledger primitives** live in `src/modules/ai-costs` and follow the same money
  rules. A provider export may carry more than two decimals; it is rounded **half-up
  to the cent** exactly once, at the boundary (`roundToCents`), and the original
  currency is kept — nothing is converted. Every `CostAmount` also carries a mandatory
  **actuality** (`observed`, `derived`, `allocated`, `estimated`, `reconciled`) and an
  immutable **source reference** (`provider`, `import`, `manual`). `money: null` means
  unknown: a total containing one unknown amount is `null`, never a partial sum and
  never zero, and an empty set is also unknown because "no data" is not "zero cost".
  `source.capturedAt` is a UTC instant; `operationDate` is a calendar day. The two
  answer different questions and are never derived from one another. Source references
  are frozen, hold identifiers only, and reject token-shaped values, so a secret is
  never stored as a source.
- **Cost ledger** (`CostEntry` / `CostAllocation`, M9-02) persists those primitives.
  An entry covers an inclusive `periodStart`..`periodEnd`, may carry dimensions that
  are already known, and is either `DRAFT` or `FINALIZED`. An allocation is a split of
  one entry that must name at least one dimension or tag; dimensions are nullable
  strings because the project/client/developer tables arrive later. The **unallocated
  remainder is derived** (`entry.amount - sum(allocations)`), never stored, so it cannot
  drift. Every write checks `allocated + unallocated === total` in integer cents: an
  allocation may not exceed the total or carry the opposite sign. A weighted split uses
  the **largest remainder** method (`allocateCents`): floor each exact share, then give
  the leftover cents to the largest fractional remainders, ties to the earliest part, so
  the result is deterministic and conserves the total. A finalization locks the entry
  and its allocations in one transaction (`SELECT ... FOR UPDATE`); later writes are
  refused and a correction is a new entry. `CostAllocation` is a child table: it has no
  `workspaceId` and is reachable only through its workspace-scoped entry.
- **Exchange rates** are stored as **snapshots** (`ExchangeRateSnapshot`), never as a
  mutable setting. A snapshot is one pair (`baseCurrency`/`quoteCurrency` read "1 base is
  worth `rate` quote"), an exact rate with ten decimals, the calendar day it is in force
  for (`rateDate`), the instant it was written (`recordedAt`) and the ledger's frozen
  source reference. The rate is never rounded on the way in; the converted amount is
  rounded **half-up to the cent** once, by `costMoney` (M9-01), and the original amount
  and currency are always kept beside it. A converted figure carries the snapshot it
  used (`Conversion.snapshot.id`), so recording a newer rate — a correction, or a rate
  observed later the same day — only affects conversions made afterwards; nothing
  already computed is rewritten. A lookup takes the latest snapshot of the pair dated on
  or before the amount's day, ties broken by `recordedAt` then identifier; a day before
  the first snapshot has **no** rate and the amount stays unknown, never converted with a
  guessed, implicit or reversed rate (the opposite pair is recorded explicitly, because
  an exact inverse is a repeating decimal). Rates enter through `recordExchangeRate`
  (manual entry today, CSV import when M9-05 lands) — there is no live rate feed, and no
  rate is ever inferred. Snapshots are workspace-scoped and are never updated or deleted
  in code.
- **Invoice reconciliation** (`ProviderInvoice` / `ProviderInvoiceLine`, M11-06,
  `/ai-costs/reconciliation`) compares three figures per provider period without letting
  one overwrite another: the estimate (`CostEntry` ESTIMATED with a `PROVIDER` source),
  the provider-reported cost (`AiCostLine` buckets **starting** inside the invoice's
  inclusive UTC days) and the invoice, typed by hand as **metadata only** — the document
  is never stored. The provider sum keeps full precision, is converted with the invoice's
  own rate snapshot when the currencies differ and is rounded half-up to the cent once;
  without a snapshot it stays **unknown** ("taux manquant"), never zero. Only `USAGE`
  lines are compared with it, within the M11-02 tolerance of **0.01**; `CREDIT`,
  `DISCOUNT`, `TAX` and `FX` lines are classified adjustments, and an `FX` line requires
  the rate snapshot. `OTHER` lines stay unmatched and keep the invoice in "écart", as
  does any gap between the total and the sum of its lines (exact to the cent). A month
  with reported usage and no invoice reads "facture manquante"; an invoice without
  reported usage reads "usage manquant". Invoices are never updated: a correction is a
  delete (audited) and a new entry. A manual or CSV estimate names no provider (the
  ledger's source constraint), so it does not appear in the estimate column.
- **Imports** are made re-runnable by a unique constraint on
  `(accountId, externalRef)`: replaying an import fails loudly instead of
  duplicating a line. The manual CSV import (page « Importer un CSV », see below) uses
  the `import:` prefix so its references can never collide with an internal one
  (`salary:`, `forecast:`), and its duplicate rule is *same operation date, same label
  (whitespace collapsed), same amount* — checked against the account's rows and within
  the file itself, and applied only when the owner asks for it.
- **Transfers** carry their sign like every other amount. A transfer entered through the
  « Virement entre comptes » form writes **two linked movements** in one database
  transaction: the source leg negative, the destination leg positive, both sharing a
  `transferGroupId`, both in the accounts' currency (a linked transfer never crosses
  currencies). The pair is one thing: each leg can be ticked against its own statement,
  editing one leg alone is refused (the two halves could diverge), and deleting either
  leg deletes both, with the confirmation and the answer saying so. A single-leg
  transfer stays possible (money sent somewhere untracked): it is simply typed by hand
  and carries no group.
- **Reconciliation** is a per-row day (`reconciledAt`), set or cleared by the
  « Pointer » button on the operations table: it records *the day the line was checked
  against a bank statement* and never touches the amount, the date or the account. A
  filter (toutes / non pointées / pointées) exists on the filters card and in the CSV
  export (`pointe_le` column, empty when unchecked — a state, not a missing date).
- **Categories** carry a kind (`INCOME` or `EXPENSE`), and a transaction may only use
  a category of its own kind — `categoryKindForTransactionType` is the single source
  of that rule, used by the form to filter the list and by the Server Action to refuse
  a replayed request. A `TRANSFER` takes no category at all: it moves money rather than
  spending it, so there is nothing to label — its amount still counts in the totals, by its
  sign (see below). Categories can be renamed, merged (same kind only: transactions,
  series and budgets are repointed, budgets the target already covers are deleted and
  counted out loud) and deleted — the management screen shows each category's usage
  first, and a kind change is refused while anything references it.
- **Budgets** are planned amounts for one category, one month and one currency. The
  amount is a positive magnitude: the category's kind says whether it is a spending
  envelope or an income target, and a plan of zero or less is refused rather than
  stored. One owner carries at most one budget per `(category, month, currency)`
  tuple — the unique index that rejects a duplicate also lets the same category hold a
  EUR plan and a USD plan at once. Amounts are never converted between currencies.
- **Table footers** add one total row per currency, never a cross-currency figure, and
  aggregate **every non-text column**: the accounts table totals the recorded balance, the
  low-balance threshold, the pending échéances and the projected balance, and counts the
  accounts (active/archived) and the date of their latest operation; the goals table totals
  the « Reste » and the monthly contributions, counts the goals and shows the closest
  deadline; the budgets table totals the planned amounts and the rolling average; the
  operations table totals the filtered rows (every filtered row, not only the displayed
  page); the échéances table totals what still waits for a decision.
  The goals' « Progression » footer is the group's **weighted accomplishment**,
  `Σcurrent ÷ Σtarget × 100` (one decimal, half-up — the same rule as a single goal, and
  never the mean of the row percentages, which would weigh a 5 € goal like a 5 000 € one);
  a non-positive sum reads 0 %.
  A footer reads « — » as soon as one of its rows holds an unknown amount (an account with
  no operation, an automatic threshold, a goal without a source or with a passed deadline,
  a category without an average): the known rows are still summed, but an unknown is never
  counted as a zero.
- **Salary simulation** lives in the budget module and writes nothing by itself: one
  hourly rate per owner, and one `WorkDay` per clicked day whose status is the level
  reached — `PLANNED` feeds the simulated budget, `WORKED` the amount really earned, and a
  third click removes the row. The rate is the only stored figure; the day, week and month
  equivalents shown next to it are derived from the configured day length and a 5-day
  week (`salaryEquivalents`). Booking is a deliberate, separate click: it creates one
  INCOME transaction for the month (amount recomputed from the **clicked days** —
  planned and worked, each counted once — category « Salaire » created when missing,
  stable reference `salary:YYYY-MM` so a month cannot be booked twice). The « Prévisions »
  tab shows that same prévision as the first row of the month's échéances, its
  registration form in the row; once recorded, the booking appears among the month's
  decisions, dated by the transaction's creation instant. Both doors call one action.
  Until that click the simulated amounts stay out of the totals.
- **Recurring forecasts** describe an expected income or expense (rent, subscription,
  salary): a label, a positive magnitude, a direction, an account, an optional category,
  a cadence (`MONTHLY`, `QUARTERLY`, `YEARLY`), a start date and an optional end date. A
  definition writes nothing to the ledger. Opening the « Prévisions » tab materialises
  the month's occurrences idempotently — the unique `(recurring, date)` and
  `skipDuplicates` make the write safe to repeat, and a decided occurrence keeps its row,
  so it is never reset to pending or offered twice. An occurrence falls on the start
  date's day of month, clamped to the month's last day (the 31st → 28/29 February); the
  clamp does not propagate, so March falls on the 31st again. A month that does not align
  with the cadence (quarterly: every third month from the start month; yearly: the start
  month) holds no occurrence. Confirmation is the only door into the accounts: it reuses
  the manual transaction path rule for rule, dates the entry on the **occurrence day**
  and stores the stable reference `forecast:{occurrenceId}`; « Passer » and « Écarter »
  record a terminal decision with its date and write no transaction. A series can be
  **edited** — label, amount, account, category, cadence, dates; moving the cadence or
  the start date deletes the still-pending occurrences so they are re-materialised on the
  new rule, and the start date is locked once a decision exists (that history is dated).
  Deleting a series is refused while one of its occurrences carries a decision — that
  audit trail, and the link to a confirmed transaction, outlives the series — so a series
  is stopped with its end date rather than erased.
- **Financial goals** are target amounts: a name, a positive target, one explicit currency,
  a target date and a status (`ACTIVE`, `ACHIEVED`, `ABANDONED`). The current amount comes
  from one of two sources: the **recorded balance** of one linked account (the signed sum
  of its transactions), or a **manual starting amount plus the logged contributions**.
  The two are mutually exclusive; a goal may also carry neither, and its progress then
  reads « inconnue », never zero. The contribution log (`GoalContribution`) holds dated
  positive amounts and notes: it is a **log entry, not a ledger transaction** — it never
  touches an account balance — and the goal's progress moves by exactly what is logged.
  Linked goals take no contributions (the balance is the single source), and both are
  owner-scoped like every other lookup; a linked account must be in the goal's currency:
  the app refuses the link rather than converting. Goals are independent of the monthly
  windows: they describe a horizon, not a month.
- **Accounts** can be renamed, retyped and its currency changed only while the account
  holds no transaction (the app never converts, and an account's history is written in
  its currency). They are **archived**, never deleted: an archived account leaves the
  entry forms and the alert engine and keeps its history readable; restoring clears the
  stamp. Accounts and categories are managed in the « Comptes » tab.
- **Property financing** is kept apart from operating cashflow on purpose. A
  `PropertyLoan` describes the money that funds a property: a positive
  `initialPrincipal`, an optional stored `outstandingBalance` with its observation date
  (`balanceAsOf`), an optional positive interest rate (a percentage), an optional term
  in months, optional monthly `paymentAmount` and `insuranceAmount`, and optional start
  and end dates. A loan carries its own explicit currency and is owner-scoped through
  its property. **None of these amounts feeds `computePropertyTotals`**: interest,
  principal and insurance are the cost of owning the asset, not its operating result,
  and the same money already appears in the budget, so adding them to the cashflow
  totals would double-count it. A missing figure — a balance, a rate, a term — reads
  « inconnu », never zero. Currencies are never converted: financing is totalled per
  currency.
- **Property events** (RE-04) describe obligations that are not financial entries yet:
  a tax, an insurance premium, maintenance, a lease renewal, an inspection, a loan
  deadline or renovation work. An event carries a kind, a label, an optional calendar
  day (`dueDate`), a status (`PLANNED`, `DONE`, `CANCELLED`), notes and an optional
  **informational** amount with its currency. It is owner-scoped through its property.
- **Due-state model** — the state is derived from the status and the date, never
  stored. `DONE` and `CANCELLED` always win; a planned event with no date is `NO_DATE`
  (never overdue); otherwise a date before today is `OVERDUE`, today is `DUE_TODAY` and
  a later date is `UPCOMING`. Calendar days are compared in UTC, so a time of day cannot
  move an event into another state, and an absent date is never fabricated.
- **The event amount never feeds a total.** It is labelled « indicatif » in the
  interface: `computePropertyTotals`, the KPI figures and the budget stay cashflow-only.
  Creating or editing an event writes only the event row and never a transaction, so an
  obligation cannot become a duplicate payment.
- **Property calendar** (`/real-estate/calendar`) reads the same event rows and the
  cashflow due dates, so the owner sees one month instead of two partial tables. It
  offers a Monday-first month grid and a chronological list, both filterable by property
  and status. Events keep their stored status; a cashflow is `DONE` once settled and
  `OPEN` before, which gives the three calendar statuses (`OPEN`, `DONE`, `CANCELLED`).
  Grouping uses the stored `DATE` value in UTC, so neither locale nor time zone can move
  an entry into another day or month: they affect display only. An entry without a date is
  never placed in a month — it appears in the list under « sans date ». The grid is built
  by a pure function (`buildCalendarMonth`), so its boundaries, leap years and empty
  months are tested without a browser.

## Documented indicator definitions

- `income` — sum of `INCOME` amounts, plus the positive `TRANSFER` amounts.
- `expenses` — negated sum of `EXPENSE` amounts, so it reads as a positive
  number; reimbursements reduce it. Negative `TRANSFER` amounts are added here.
- `transfers` — absolute volume of `TRANSFER` amounts. A **subset** indicator: those
  amounts are already counted in `income` or in `expenses`, never on top of them, and the
  volume equals the sum of what they added to the two sides.
- `net` — `income - expenses`, transfers included. A transfer moves money for real, so it
  counts by its sign: recording both legs of one internal transfer leaves the net
  unchanged, while a single leg (money sent to savings, whose destination is not tracked)
  lowers it.
- Budget follow-up (budget page, « Suivi » tab) — planned versus actual for one month,
  per category and currency. It reuses the rules above rather than defining its own, so
  a figure here always equals the same figure elsewhere:
  - *planned* — the budget amount, a positive magnitude whatever the category's kind.
  - *actual* — transactions dated in the month (operation date, exclusive upper bound),
    attached to the category and carrying the row's currency only. An `EXPENSE` is
    reported positive, an `INCOME` positive, so both read in the plan's direction; a
    refund (a positive amount on an `EXPENSE`) reduces the actual, and refunds exceeding
    the spending legitimately give a negative actual. Transfers have no category by design
    and never appear; uncategorised transactions are ignored.
  - *remaining* — planned − actual. Negative on a spending budget reads « Dépassé »; an
    income goal reads « Objectif atteint » or « Sous l'objectif », never "over budget".
  - *totals* — the rows of one currency and one kind added up: one total for the month's
    spending envelopes, one for its income goals. A kind is never summed into another (an
    envelope and a goal do not read in the same direction) and no total crosses
    currencies. The Suivi tab writes them under the table, the dashboard shows them as
    cards whose colour follows the same reading as the badges; a month without budget has
    no total at all, rather than a zero.
  - Months without transactions keep their budget rows with a zero actual, and no figure
    is ever converted between currencies: a transaction in another currency does not feed
    the row.
- Salary simulation (budget page, « Salaire » tab) — a planning view whose figures are
  only written into the accounts through the explicit booking button. A day clicked once
  is `PLANNED`, clicked twice `WORKED`, a third click removes it; the two states are
  disjoint, so no day counts twice:
  - *hourly rate* — month-scoped (`SalaryRate` change points): a rate saved for a month
    applies from that month on, until the next entry. A month before the first entry has
    no rate at all — its simulation and its booking are refused rather than computed
    from an invented default. The day length and the currency are global simulator
    options (`SalarySetting`, one row per owner).
  - *planned* — sum of the hours of `PLANNED` days × the month's hourly rate.
  - *worked* — sum of the hours of `WORKED` days × the month's hourly rate.
  - *total simulated* — planned + worked.
  - *equivalents* — day = rate × configured hours per day; week = day × 5 working days;
    month = week × 52/12. Displayed for information only, never stored.
  - *booking* — one INCOME transaction per month, labelled « Salaire {mois} », category
    « Salaire » (created when missing), amount = the month's **simulated** amount
    (planned and worked days, each counted once, at the month's rate) — the very figure
    the Prévisions tab displays, so a month can be recorded as soon as it is planned.
    The unique `(account, externalRef = salary:YYYY-MM)` refuses a second booking of the
    month.
- Recurring forecasts (budget page, « Prévisions » tab) — a planning view kept apart
  from the ledger on purpose. Definitions and occurrences live in their own tables and
  feed **no actual total**: `computeMonthlyTotals`, the budget follow-up and the charts
  read `Transaction` rows, so a forecast moves a figure only on the day an occurrence is
  confirmed — and that confirmation writes an ordinary transaction (same validation,
  same aggregation rules, dated on the occurrence day). « Passée » and « Écartée » are
  decisions with a date, not hidden deletes, and both create no transaction. All dates
  are calendar days (`DATE`, UTC midnight) like every operation date; "today" and the
  default month follow the same UTC calendar (`currentMonthKey`), so a late occurrence
  is flagged against the convention every monthly window already uses. The same tab
  shows the month's **salary prévision** — computed on the fly from the simulator's
  calendar, never stored — as the first row of the échéances, with its registration in
  the row; recording it calls the same booking action as the Salaire tab, so the two
  tabs can never disagree. The tab also shows the month's **loan instalments** in their
  own read-only table: one row per payment, dated from the loan's first due date (payment
  day clamped to the month's last day, exactly like a series), with the nature
  (« Amortissement » or « Intérêts seuls (différé) »), the monthly instalment, the
  insurance and their sum. A loan with no recorded first due date is listed with the
  reason instead of silently disappearing, and a loan whose recorded balance is zero is
  settled, so its series stops instead of inventing instalments. Nothing here is
  confirmable: a loan carries no account yet (M21-03), so no échéance and no transaction
  can be written — and a series
  that already covers the same payment would count twice, which the table says. A missing
  rate, term or insurance leaves the corresponding part unknown, never zero: the amount
  is then partial and the row names the missing part. The **6-month scheduler** below the
  list projects the same rules forward: each month's per-currency row completes the
  series' occurrences with the month's salary — the simulation of its clicked days, or
  the amount already booked — and with the loan instalments, shown separately under
  « Dont prêt », so an upcoming month's expected net includes the wage and the loans. A
  month with no clicked day contributes no salary amount (never a zero), the scheduler
  never materialises anything, and like every forecast figure these projections stay out
  of actual totals.
  Each row also carries a per-currency **simulated balance**: the recorded cumulative
  strictly before the window, advanced month by month by everything dated in that month
  — recorded operations (a booked salary included: it is a real transaction) and pending
  movements (planned occurrences, simulated salary, loan instalments) — so no movement is
  counted twice and a month never includes money dated later. A currency with no recorded operation at all
  reads « — »: a balance that was never recorded is not a zero.
  Above the list, the tab sums the month into per-currency
  **prévisionnel** figures — expected income, expected expenses and the expected net —
  counting pending and confirmed movements (a prévision that came true is still part
  of what the month was expected to be), including the loan instalments, and excluding
  passed and dismissed ones. Like every forecast figure, these totals never feed an
  actual total: only recorded transactions do.
- Financial goals (budget page, « Objectifs » tab) — progress of a savings or repayment
  target, always shown as an amount **and** a percentage, with the currency explicit on
  every figure. The rules are fixed here so the table can be read without guessing:
  - *current* — the manual amount plus the logged contributions when the goal carries
    them; otherwise the recorded balance of the linked account (the signed sum of its
    transactions). A manual goal with neither an amount nor a contribution, or a goal
    whose linked account has no recorded transaction, reads **unknown** with the
    reason displayed — never 0: "nothing recorded" is not "nothing saved". A real
    0,00 € (an account whose movements net to zero) is shown as 0,00 €.
  - *remaining* — target − current; negative when the goal is exceeded, so an over-target
    goal stays visible as such.
  - *percentage* — current ÷ target × 100, rounded **half-up to one decimal**
    (`Decimal.ROUND_HALF_UP`). Above 100 % for an exceeded goal; a non-positive current
    reads 0 %, the overdraft being told by the amounts rather than by a negative
    percentage.
  - *months left* — whole calendar months between the current month and the target month
    (UTC). The target month itself counts as zero: the deadline falls this month.
  - *monthly contribution* — remaining ÷ months left, rounded **half-up on cents**; with
    zero months left it is the whole remaining amount (the deadline is now), and it is
    not defined once the target date has passed or the goal is reached — the table states
    the reason instead of a figure. The division is guarded, never a division by zero.
- Savings threshold (budget page, « Objectifs » tab, above the goals) — the cushion a
  savings account should hold, computed, never stored:
  - *window* — **six calendar months starting with the current one** (`savingsWindow`):
    the money must cover what is still ahead, including the month being lived through.
    Each month counts whole, whatever the day of the month.
  - *expected expenses* — the recurring EXPENSE definitions of the Prévisions tab,
    summed month by month through `occurrenceDatesForMonth` (the series' day of month,
    clamped to shorter months, nothing before the start or after the end). Income
    series are ignored; nothing is averaged or extrapolated.
  - *currency* — one threshold per currency, resolved through each series' account (the
    same rule as the Prévisions tab). Currencies are never converted.
  - *savings* — the accounts typed `SAVINGS` of that currency; their **recorded**
    balances are added up. No account is not a figure, and an account with no recorded
    transaction reads **unknown**, never zero — progress and shortfall stay blank until
    something is recorded.
  - *progress* — savings ÷ threshold × 100, half-up to one decimal; *shortfall* —
    threshold − savings, negative when the cushion exceeds the threshold. A real zero
    balance stays a known zero: 0 % and the whole threshold to constitute.
  - *runway* — how many months of expected expenses the recorded balance covers,
    `savings × 6 ÷ threshold`, half-up to one decimal: 6,0 months means the full
    cushion is there. A non-positive balance reads 0 — the debt is told by the amount —
    and an unknown balance leaves the figure blank like the rest.
- Comparison of periods (budget page, « Analyse » tab) — the displayed month against
  the previous month and the same month one year earlier, per currency, using the same
  `income` / `expenses` / `net` definitions as the totals cards above (transfers
  included by their sign):
  - a side with **no transaction at all** in that currency is not a zero month: it reads
    « — » and no delta is computed against it;
  - *net delta* — current net − previous net, signed (positive = the month improved);
  - *net percent* — the delta divided by the **absolute value** of the previous net, one
    decimal, so its sign follows the delta; `null` — displayed as no percentage — when
    the previous net is exactly zero, because dividing by zero has no honest rate;
  - the per-category detail of the displayed side of the ledger compares the three
    periods category by category; a category absent from a month that was read entirely
    is a real zero for that month, never "unknown";
  - when any of the three period reads reaches its row bound, the whole comparison is
    hidden with an explanation rather than shown partial: a truncated month would read
    as a calmer month.
- Rolling category averages (budget page, « Budgets » tab) — the display-only suggestion
  used to help set an envelope: over the **three months before the displayed one** (a
  running month is not an average yet), `computeCategoryAverages` sums each category's
  actual — expenses positive, refunds reducing, income as received, per currency — and
  divides by the **fixed** window length, empty months included, because "what does this
  category cost per month" is the question a budget answers. `activeMonths` says how
  many of the three actually hold rows. Transfers and uncategorised rows are skipped
  (there is no category key to attach them to), the average is rounded half-up on cents,
  and when the read reaches its bound the column shows "—" instead of a partial history.
  The suggestion list opens the budget form pre-filled with the average — nothing is
  stored until the form is submitted.
- Projected balance (budget page, « Comptes » tab) — the end-of-month estimate per
  account: **recorded balance + the month's pending occurrences** (the échéances the
  Prévisions tab materialised and the owner has not decided yet; an already-confirmed
  one is a real transaction and sits inside the balance already). The simulated salary is
  deliberately not added: until it is booked, no account owns it, and guessing one would
  be inventing data. On a past month the figure reads as "what was still to be processed".
  An account with no recorded transaction keeps an **unknown** starting balance: its
  projection stays "—" while the pending net is still told — nothing is made up from it.
- Expense simulation (budget page, « Simuler une dépense ») — a **read-only** scenario
  built from the same rows as the Prévisions and Suivi tabs. It writes no transaction
  and changes no threshold.
  - The total is the sum of the payments; it is never typed separately. A scenario may
    split one expense into several dated payments, possibly on different accounts.
  - A payment may omit its account. The engine then suggests a split: checking, cash
    and card accounts before other accounts, and savings last; within one family, the
    largest projected balance first. It tries to preserve the configured low-balance
    threshold, then keeps balances positive, and only in a last pass accepts going
    below the floor. Accounts without a recorded operation and archived accounts are
    never used; an amount no account can receive stays explicitly unallocated.
  - The window starts at the current month and always covers the current month plus the
    next six. A past or future payment widens it, three months follow the last payment,
    and 24 months is the hard bound.
  - *Balance before scenario* — opening balance + recorded operations + pending
    forecasts dated in the month. *Balance after scenario* — the same, plus the
    simulated payments. A confirmed forecast is already a recorded transaction and is
    never counted twice.
  - The salary simulation is a **currency-level** forecast: it advances the global
    balance but no account balance until it is booked.
  - *Account point low* — the minimum projected balance of an account over the window.
    *Global point low* — the same for the sum of the currency's accounts.
  - The floor is resolved per account, in this order: the account's own
    `lowBalanceThreshold` (Comptes tab), then a positive global `LOW_BALANCE` rule
    when it applies to the account's currency and is at least the suggestion, then a
    **suggestion of one month of expenses** — the average of the last three complete
    months, or the current month's still-pending expenses when they are higher. The
    analysis labels the source on every account. The suggestion is simulation-only;
    the alert engine uses the account setting or the global rule, and an account setting
    remains active even when the global rule is disabled.
  - A negative balance is flagged even without a positive floor. A breach already
    present before the scenario is distinguished from one the scenario causes.
  - An account with no recorded operation keeps an **unknown** balance, never zero.
    Currencies are never converted; a scenario is single-currency.
  - With a category selected, the budget impact reuses the Suivi rules (expenses
    positive, refunds reducing, transfers and uncategorised rows excluded) and, when
    the rule is enabled, applies the `BUDGET_THRESHOLD` percentage as the preventive
    alert line. A month without a budget is « no budget », not a zero envelope.
- Property totals — each cashflow entry counts once. When an entry is linked to
  a transaction, the transaction is the only source of the amount. Amounts are never
  converted: the totals are expressed in the property's own currency
  (`selectCashflowTotalsCurrency`), an entry in another currency is excluded and
  counted (`foreignCurrencyCashflows`) rather than summed, and the sale indicator reads
  the net invested capital as **unknown** as soon as one entry was excluded — a total
  covering one currency is not the property's whole result.
- Property financing (real-estate page, « Financement » card) — the loans of a property,
  shown beside the operating figures and **never added to them**:
  - *monthly cost* — the sum of each loan's monthly payment + insurance, per currency;
    « inconnu » when no loan of that currency records either, never a zero;
  - *outstanding debt* — the sum of the recorded `outstandingBalance` snapshots, per
    currency; a loan whose balance was never recorded is excluded from the total and
    counted apart (its debt is unknown, not zero);
  - *rate* — an annual percentage, positive; the two-decimal amount parser is reused, so
    a missing rate reads « inconnu »;
  - the operating totals of the property (`income`, `expenses`, `net`) are untouched by
    any loan: financing is a separate ledger of cost, not a movement of the property's
    cashflow.
- Property valuation and sale indicator (property detail, `/real-estate/{id}`) — a
  projection built only from the owner's recorded amounts. It forecasts no market
  price and is not investment advice. Prices use the property's own reference
  currency; cashflow entries keep theirs, and no figure is ever converted.
  - *net invested capital* — acquisition price + cumulative operating expenses −
    cumulative operating income (rents already deducted, financing excluded). It reads
    **unknown** when the acquisition price is missing or when the cashflow totals are
    in another currency than the prices; never a zero.
  - *outstanding debt* — the recorded loan balances in the property's price currency.
    A property without loans has a known debt of 0. One loan without a recorded balance,
    or in another currency, makes the total unknown: partial sums understate the debt,
    and conversion would invent a rate.
  - *break-even sale price* — net invested capital + outstanding debt, **excluding
    selling costs** (unknown before the sale). Selling at this price would repay the
    capital left in the property and its debt.
  - *target sale price* — break-even price + target margin × net invested capital. The
    margin is stored per property (`targetGainRate`, 10 % by default, 0–100 %). A
    non-positive net invested capital uses a zero base, so the target is the break-even
    price instead of a lower figure derived from a negative base.
  - *estimated equity* — the latest append-only valuation − outstanding debt, only
    when both figures are known in the same currency. With no valuation, an unknown
    debt, or a currency mismatch it reads **unknown**, never zero. *Estimated gain* —
    estimated equity − net invested capital, before selling costs. A dated entry is
    required for the legacy single-value form; history rows carry their own valued-on
    date, amount, explicit currency and optional source note. New rows are append-only
    so prior valuations remain auditable; currencies are never converted.
  - *gap to target* — target price − estimated value; positive means the target is still
    ahead. The status is one of: sold, no estimate, unknown (a missing input), below
    target, target reached — printed literally, never inferred from a zero.
  - *recorded sale* — a sale is a dated event, not a deletion: the property keeps its
    cashflows, loans and history. *net proceeds* = sale price − selling costs −
    outstanding debt; *gain* = net proceeds − net invested capital. The three sale
    fields are asked together (costs may be 0), so a sale recorded through this flow
    always carries its price; a legacy date saved without one reads « prix non
    renseigné » and can be completed from the detail page. A gain that cannot be
    computed reads unknown with its reason.
  - *history* — purchase, cashflows (settled date, else due date, else creation date),
    loan starts, valuation and sale, most recent first. A cashflow linked to a
    transaction carries the **transaction's** amount, like the totals, so the history
    and the figures can never disagree.
- Property performance indicators (property detail, « Indicateurs de performance »,
  RE-03) — `computePropertyKpis`, a pure function of the property's cashflow entries,
  loans and one explicit window. No market benchmark is read and nothing is extrapolated.
  - *window* — always twelve whole months, so a sum over the window is an annual figure
    and a yield needs no annualisation. Two windows are offered: the twelve last months
    (`?period=trailing`, the default, current month included) and a calendar year
    (`?period=YYYY`, offered only when something is dated in it). A malformed, pre-1970
    or future value falls back to the rolling window instead of failing the page. The
    bounds are `start` inclusive and `end` exclusive, so one entry belongs to exactly one
    window.
  - *dating* — an entry is placed by its settlement date, else its due date, else its
    creation date (`cashflowEntryDate`), the rule the history already uses, so the two
    can never place one entry in different periods.
  - *currency* — the reference currency is the property's price currency. An entry in
    another currency is excluded and counted, never converted; the yields read unknown as
    soon as the window holds one, because the sums would then describe only part of the
    rent. Loan currencies follow the same rule.
  - *rental income* — the INCOME entries dated in the window; *operating expenses* — the
    EXPENSE entries, reported as a positive number. A transaction-linked entry is resolved
    once (`resolveCashflowAmount`), exactly like the property totals, so no money is
    counted twice. An entry with neither an amount nor a transaction is excluded and
    counted rather than failing the card.
  - *NOI* — rental income − operating expenses.
  - *financing cost* — monthly payment + insurance of each loan, multiplied by the months
    the loan is active inside the window (monthly granularity: a loan started mid-month
    costs a full month). A loan repaid before the window costs nothing; a loan without a
    start date is counted over the whole window and says so. A loan in another currency,
    or one recording neither payment nor insurance, makes the cost **unknown** — never a
    partial sum, never a zero. Financing is read from the loan records only: a loan
    instalment must not be entered as a property cashflow.
  - *cash flow after financing* — NOI − financing cost; unknown as soon as the financing
    cost is.
  - *gross yield* — rental income ÷ acquisition price, in percent; *net yield* — NOI ÷
    acquisition price. The denominator is the acquisition price, never a valuation, and
    the numerator is not annualised: both read unknown when the acquisition price is
    missing, when the window is the calendar year still running (a partial year is not
    extrapolated), when the window holds no cashflow, or when it holds a foreign-currency
    one.
  - *occupancy* — the property's declared `PropertyOccupancy`, shown beside the one signal
    that is measurable today: the number of months with at least one recorded rent. There
    is no lease table, so neither the declared status nor the absence of rent is turned
    into an occupancy *rate*.
  - *no data* — a window without a single cashflow computes no figure at all and the card
    says so, instead of printing a grid of zeros. A property with recorded expenses but no
    rent does show a real rental income of 0, with its months-with-rent count beside it.
- GitHub issues — only **open** issues and pull requests are kept, and only the
  fields needed to act: title, link, author, **assignees**, **milestone**, comment
  count, labels, dates. No description, no comment body, no source code: reading them
  stays at the provider.
  - `recent` — opened less than 14 days ago, whatever the kind.
  - `unanswered` — an *issue* (not a pull request) open for at least 3 days with
    zero comments. This is the signal that goes unnoticed in a busy repository.
  - `pullRequests` — open pull requests, counted apart: they are review work, not
    reports.
  - `stale` — an issue open for at least 90 days. Reported, never judged: a
    long-lived issue may be a deliberate plan.
  - `oldestOpen` — the oldest open issue, with its age in whole days.
  A closed issue leaves the list at the next synchronisation, which is what keeps
  it a to-do list rather than an archive.
- Issues per repository — `summariseByRepository` counts each repository's open
  issues, pull requests, new entries and unanswered entries, and is never truncated:
  the flat list is capped for readability, a repository is not. Focusing one
  repository (`?repo=owner/name`) recomputes every indicator on that repository
  alone, so the figures always describe the rows displayed beside them. The wording is
  literal: the list is rendered by the explorer below.
- Issue explorer — filters combine as an intersection (`filterIssues`): repository,
  kind, assignee (including "personne"), label, milestone (including "aucun"), flag
  (`sans réponse`, `ouverte récemment`, `ancienne`, `sans assigné`), title search, and
  sort (recent, oldest, comments, activity). The flags reuse the very predicates that
  draw the badges, so a filter and a badge can never disagree. The controls are built
  from the values actually present in the data, and a value that no longer exists is
  ignored rather than applied: a filter that matches nothing while its select shows
  "Tous" would be a screen that lies.
- Milestones — `listMilestones` keeps the provider's counters and due date, plus the
  number of issues followed here and how many of those have no assignee. The card names
  both figures because they differ: the provider counts everything attached to the
  milestone, this dashboard counts what it stores. `describeMilestoneDue` never calls a
  closed milestone late — its due date is history, not a warning.
- Work queue (integrations page, « File d'attente », DA-01) — the actionable view: what
  needs a decision now, computed **only from the issues and milestones already stored**
  (`buildWorkQueue`, a pure function of the rows and a clock). It reuses the very
  predicates the explorer and the badges use, so a queue rule and a badge can never
  disagree, and it reads the **same filtered set** as the explorer, so both views
  describe the same selection. An issue may appear in several buckets — each is a
  distinct reason to act. Each bucket is sorted by « Ouverte depuis », smallest lapse
  first (most recently opened first), by default; the column headers (Sujet, Assigné à,
  Ouverte depuis) switch the column and direction through `?queueSort=<column>.<asc|desc>`.
  Ties fall back to repository and number, so the order is stable; an unassigned item
  sorts as an empty name:
  - *Sans réponse* — an issue open for at least 3 days with zero comments
    (`isUnanswered`, the same rule as the "Sans réponse" badge).
  - *Pull requests anciennes* — an open pull request at least 14 days old
    (`DEFAULT_OLD_PULL_REQUEST_DAYS`). Reported, never judged: an old PR may be a
    deliberate wait.
  - *Issues sans jalon* — an issue with no milestone (a pull request is not listed here:
    the rule is about issues).
  - *Sans étiquette* — a row with no label at all: no nature, no priority signalled.
  - *Travaux bloqués* — a row whose labels include one of `BLOCKED_LABELS` (« blocked »,
    « bloqué », « on hold », « waiting », « en attente »…), matched case-insensitively.
    The convention is a documented constant, not a per-owner setting.
  - *Jalons à échéance* — open milestones that are overdue or due within
    `DEFAULT_MILESTONE_DUE_SOON_DAYS` (7) days, split into the two, soonest first. A
    closed or undated milestone never appears, exactly as `describeMilestoneDue` reads it.
  **Review state is deliberately absent.** Whether a pull request awaits review (draft
  flag, requested reviewers, review decision) is not in the issues payload this
  integration reads; obtaining it would need a separate bounded `/pulls` call. DA-01
  makes no such call: the queue signals old pull requests by their age and says so in
  the card, rather than inventing a review state it cannot know. An issue with no
  milestone or no label is a real state, never a zero; a milestone without a due date is
  never "due soon".
- Activity metrics (integrations page, « Indicateurs d'activité », DA-02) —
  `buildActivityMetrics`, a pure function of the stored snapshots and a reference
  instant `now` (the render time): the same rows and the same `now` give the same
  figures. They read **every stored row**, not the explorer's filtered selection. The
  card only appears once a connection has synchronised at least once, and it names the
  last read. They describe a backlog and are never a measure of people.
  - *Pull requests ouvertes* — the number of stored `PULL_REQUEST` rows, i.e. open at the
    last synchronisation. Unavailable (not zero) when no connection reads pull requests
    (GitLab does not today).
  - *Âge médian des PR ouvertes* — the median of `floor((now − openedAt) / 1 day)` over
    those rows; the mean of the two middle values for an even count. No open pull
    request means no median ("—"), not an age of zero.
  - *Dépôts inactifs* — a stored project whose last provider-reported activity is at
    least `DEFAULT_INACTIVE_DAYS` (30) whole days before `now`. The window is that
    threshold. The source differs per provider and is not the same signal: GitHub
    `pushed_at` (last push, any branch), GitLab `last_activity_at` (also moved by issue
    and merge request activity). A project without a usable date is listed as
    *inconnue*, never counted as inactive or active. The table lists inactive and
    undated repositories, sorted by « Dernière activité », smallest lapse first, by
    default; its headers switch to the repository name or the other direction through
    `?activitySort=<column>.<asc|desc>`. An undated repository always sorts last: an
    unknown date is not "the oldest".
  - *Avancement des jalons ouverts* — over open milestones only, the provider's closed
    counters divided by its open + closed counters (the same counters as the milestones
    card, which cover items not followed here). No item attached to any open milestone
    means no figure ("—"), not 0 % or 100 %.
  - *Délai ouverture → fusion* and *débit d'issues* — **unavailable, by decision.**
    Snapshots keep open issues and pull requests only, and a row that disappears may
    have been closed, merged, transferred or have left the bounded fetch; there is no
    `mergedAt` and no closed history to compute either honestly. Providing them needs
    an additive, bounded fetch of recently closed items (new fields or a table, a
    migration and more provider quota) — a separate ticket, not part of DA-02.
- Repository health (integrations page, « Santé des dépôts », DA-05) —
  `buildRepositoryHealth`, pure functions over the stored projects and milestones and a
  reference instant. Each indicator states its rule on screen and lists the repositories
  it flags, linked to the provider; there is no global score and nothing implies a
  write. A repository is **flagged**, **fine** or **not evaluated** (with the reason) for
  each indicator, and "not evaluated" is never counted as fine:
  - *Dépôts inactifs* — the activity metrics rule, reused rather than restated
    (`projectLastActivity`, `DEFAULT_INACTIVE_DAYS` = 30), listed from the shortest to
    the longest inactivity, so the repositories that just went quiet lead. Every other
    indicator lists its repositories by name.
  - *Backlog d'issues* — the provider's open issue counter is at least
    `DEFAULT_BACKLOG_THRESHOLD` (25). The provider counter is used rather than stored
    rows because issues are only stored for the bounded selection, and only on GitHub.
    GitHub's counter includes pull requests, and the text says so. GitLab lists
    projects with `simple=true`, which carries no counter, so the indicator is not
    evaluated there. DA-02 defines no issue backlog figure (only pull request counts),
    so there was none to reuse.
  - *Jalons en retard* — at least one open milestone past its due date, read exactly as
    `describeMilestoneDue` reads it (a closed or undated milestone is never late). Only
    evaluated where milestones are read: GitHub, and repositories inside the bounded
    selection, computed with the adapter's own `selectRepositoriesToScan` per connection.
  - *Sans description* / *Sans topics* — the repository has no description, or no topic.
  - *Métadonnées manquantes* — no default branch, which usually means an empty
    repository.

  Repositories an indicator cannot judge are grouped by reason (`groupUnavailable`):
  each reason is stated once, followed by the repositories it concerns, rather than
  repeated after every one of them.

  **Storage decision:** description and topics were not stored. They are already in
  the project listing both providers return, so they are kept in the existing
  `ProjectSnapshot.metrics` JSON as `hasDescription` (boolean) and `topicCount`
  (number) — no migration, no extra request, and only the *presence* of a description,
  never its text. A key the payload did not carry is stored as `null`; a snapshot taken
  before this change has no key at all; both render "not evaluated", and the next
  synchronisation fills them. GitLab falls back to `tag_list` on instances older than
  `topics`.
- Budget charts — two, each answering a question the monthly table cannot. Both reuse
  the aggregation rules above instead of defining their own, so a number in a chart
  always equals the same number in a table:
  - *Trend over 12 months* — one point per month ending on the selected month, income
    above the axis and expenses below, with the monthly net printed above each column.
    Transfers count by their sign, like the totals above. Months without data are drawn as
    zeros rather than skipped, so a gap reads as "nothing recorded" and the time axis keeps
    its scale.
  - *Where the money goes* — the selected month per category, largest first, with each
    share of the total. `EXPENSE` by default, `INCOME` through `?breakdown=INCOME`. A
    refund reduces its category, exactly as it reduces the monthly total, so a category
    can legitimately be negative. Transactions without a category keep their own
    "Sans catégorie" line, and transfers a "Transferts entre comptes" line rather than
    being merged with them: a transfer has no category by design. Dropping either would
    make the bars fail to add up. The
    smallest categories are merged into one "Autres" line once the row budget is
    reached, and the total stays exact.
- Prévisions chart — *the month's balance, day after day* (« Prévisions » tab), **three
  lines** on one axis:
  - *solde enregistré* — the currency's balance strictly before the month, advanced by each
    recorded operation;
  - *échéances du mois* — the month's undecided movements as their own cumulative from zero
    (their weight so far, not a balance), loan instalments included;
  - *simulé cumulé* — **report simulé** + recorded + échéances, i.e. the simulated balance
    the six-month schedule shows, accumulated day by day.

  The **report simulé** is what the simulation had already counted and the ledger never
  received: the previous month's undecided échéances, its simulated (unbooked) salary and
  its loan instalments (a loan has no account, so nothing records them there).
  Without it the simulated line would restart from the recorded balance every month and
  silently drop the month before; a decided occurrence or a booked salary is a recorded
  operation and is therefore never carried a second time. It covers the **immediately
  preceding month** only — bounded and predictable; chaining further back would need a
  documented start of the simulation. The **six-month schedule starts from the same
  carried report**, so the chart's last point and the schedule's row for that month give
  the same simulated balance (`projection.test.ts` guards the invariant).

  The gap between the recorded line and the simulé cumulé is exactly what waits for a
  decision, so a projection is never drawn as money. A movement dated outside the month is
  refused rather than drawn on another day; one point per calendar day, empty days
  included; the start, the carried report, both month-end figures, the échéances total and
  the lowest point of the simulé cumulé are printed under the drawing. The legend is
  interactive: each line can be hidden on its own (hiding two isolates the third), the axis
  rescales to the lines still shown, and the tooltip lists only those; « Tout afficher »
  restores all three. Hidden state is per chart and never stored. A currency nothing
  was ever recorded in has no balance to draw (a currency with in-month operations only
  starts at zero, like the six-month schedule); a truncated window read hides the chart
  instead of showing a partial curve. The series is built by `buildDailyBalance`
  (`modules/budget/evolution.ts`).

The Prévisions chart is the one **client-side** chart: it uses the shadcn/ui chart
primitives (`components/ui/chart.tsx`) on top of Recharts, with a step line per series,
tooltips and a legend. The trade-off, accepted deliberately: it adds a client bundle and
hydration where the rest of the dashboard has none, in exchange for a conventional,
interactive chart. The numbers it draws are still computed on `Decimal` server-side and
sent as plain numbers; only formatting happens in the browser, and the exact figures
remain printed under the drawing. The two other budget charts (trend, category breakdown)
stay plain server-rendered SVG with no dependency.

- Project profitability (M15-01, `modules/profitability/rules.ts`, rules `v1`) — one
  deterministic calculation per currency, never converted, over an inclusive day range.
  *Recognised revenue*: an invoice counts on its issue day for its amount unless it
  carries a recognition snapshot (which then counts instead, its day and amount); a
  credit note subtracts its own amount on its own issue day; payments, refunds and
  write-offs never change recognised revenue. *Direct cost*: ledger entries whose period
  starts in the range; an entry with allocations counts through them, the unallocated
  remainder goes to the entry's own project, so each cent lands once. *Overhead*: what
  lands on no project, spread over the projects with positive recognised revenue in
  that currency, in proportion to it (largest remainder, whole cents); with none it
  stays unallocated. *Contribution margin* = revenue − direct cost; *project result* =
  contribution margin − allocated overhead. Conservation per currency: direct cost +
  allocated overhead + unallocated overhead = every cost of the range. Every result
  carries its rule version; the service refuses without `read-internal-rates`.
- Forecast at completion (M15-02, `modules/profitability/forecast.ts`, rules `v1`) —
  per project and currency, never converted, as of a calendar day (the workspace's today
  on `/micro-business/forecast`, « Coût final »). *Actual to date (observed)*: direct
  cost attributed by profitability rules v1 over the whole ledger up to the day; allocated
  overhead stays outside the cost at completion. *Remaining (estimated)*: missing project
  end date reads insufficient (never zero); an end date reached means complete, 0
  remaining; otherwise the latest manual estimate (`ProjectEstimate`) dated on or before
  the day; otherwise a burn projection — direct cost of the last 90 days (the day
  included) ÷ 90 × remaining days through the end date, rounded half-up once to the
  cent, only with at least 14 days carrying attributed cost; fewer days read
  insufficient. *Recurring (estimated)*: subscription renewals and recurring business
  expense occurrences strictly after the day and up to the end date, generated up to ten
  years after it (past that the result is flagged truncated); each occurrence is spread
  by largest remainder over the projects with positive recognised revenue in that
  currency to date whose end date covers the occurrence, and stays unallocated when
  none qualifies (allocated + unallocated = total per currency). *Computed total* =
  actual to date + remaining + recurring, `null` when the remaining segment is
  insufficient. *Override* (`ProjectForecastOverride`): the latest non-revoked manual
  override dated on or before the day replaces the total; the computed total and its
  segments stay visible beside it, with actor and mandatory rationale; revocation stamps
  the row (`revokedAt`) and the computed total applies again. Estimates, overrides and
  revocations are audited (`project_estimate.record`, `project_forecast.override`,
  `project_forecast.override_revoke` — identifiers, currency and day only). The page
  `/micro-business/forecast` shows the method and the per-project segments.
- Project economics (M15-03, `modules/profitability/economics.ts`,
  `/micro-business/projects/[id]`) — one project, lifetime to the as-of day (the
  workspace's today), per currency, never converted. *Facturé (émis)*: invoices issued on
  or before the day; *avoirs*: credit notes issued by then; *facturé net* = facturé −
  avoirs; *reconnu*: profitability rules v1 recognised revenue (snapshots and credit
  notes respected); *encaissé*: payments − refunds dated on or before the day; *reste dû*:
  per invoice statement with rows dated up to the day; *coût direct*, *frais généraux*,
  *marge sur coûts directs* and *résultat*: profitability rules v1 computed workspace-wide
  (overhead allocated identically to every other view), with drill-down rows showing each
  attributed entry's full amount and the project's share (allocations first, remainder to
  the entry's project), the overhead pool entries and the revenue share basis.
  *Estimate variance*: each manual remaining-work estimate implies a completion total =
  direct cost attributed to the project up to the estimate's recorded day + estimated
  remaining; variance = retained forecast total (computed or overridden) − implied total
  (positive = overrun; unknown when the forecast total is unknown, never zero); the
  estimate history is listed newest first. *Imported invoices*: matched `BillingInvoice`
  rows of the project are listed for reference only and never enter recognised revenue or
  margin (M15-01 perimeter). *Delivery activity*: mapped repositories (links to
  `/integrations?repo=` when the provider-cased name is known and `/micro-business/mapping`)
  plus time entries linked to the project (exact total and a bounded newest-first page),
  read only while the `development` module is active; no internal rate is multiplied.
  Revenue, imported invoices and delivery are readable by every member; costs, margin,
  forecast, estimate variance and cost drill-down are read and rendered only with
  `read-internal-rates`, other roles see « Indisponible » and no confidential query runs.
  An over-bound read hides the confidential sections rather than showing partial figures.
- Unbilled completed work (M15-05, `modules/micro-business/unbilled.ts`,
  `/micro-business/unbilled`, « À facturer ») — findings are recomputed on read, so
  re-running never duplicates; decisions are the only stored rows. *Activity*: pull
  requests with state MERGED whose merge instant falls on a calendar day of the last
  12 calendar months ending with the as-of month (workspace time zone); each is
  resolved to one project by the repository-to-project rules (M14-01, branch/paths/
  repository for pull requests). Ambiguous, unmapped or unknown-repository pull
  requests are counted as skipped, never guessed; internal and non-billable projects
  are never flagged (archived billable projects are). *Coverage*: a project and month
  is covered when the project has a manual invoice (`RevenueDocument` kind INVOICE)
  issued within that same calendar month; credit notes never cover (retainer projects
  follow the same rule); invoices dated after the as-of day are ignored; imported
  provider invoices are not checked. *Finding*: an uncovered project and month with
  merged activity, with evidence per pull request (repository#number, title, link,
  merge day, mapping rule). Wording states that no invoice was found on the data read
  — never a certainty — and that nothing is invoiced automatically. *Decisions*
  (`UnbilledWorkDecision`, append-only): `LINK_INVOICE` (a manual invoice of the same
  project and workspace, re-checked server-side), `DISMISS` (mandatory reason),
  `DRAFT_BILLING` (a saved suggestion « Prestation — projet — mois »; creates no
  invoice, quote or revenue row). The latest record per project and month is the active
  status; every action is audited (`unbilled.link_invoice`, `unbilled.dismiss`,
  `unbilled.draft` — identifiers, month and invoice id only, never the reason) and
  writes require the business-manager guard; every member with the module reads the
  page. Reads are bounded (5,000 merged pull requests with a truncated notice,
  1,000 decisions with an honest hidden state above).

An indicator is only displayed once its definition is written down, which is
what this section is for.

## Alert engine (BP-05)

Alerts are **observations** about the owner's own data, produced by deterministic
rules: a threshold, a comparison, an explanation. No rule writes to the ledger, and
no machine learning or statistical heuristic runs in this first pass. The rules live
next to what they read — `budget/alerts.ts` (low balance, budget overrun, budget
threshold, unusual expense), `integrations/alerts.ts` (stale synchronisation),
`real-estate/alerts.ts` (overdue event), `micro-business/alerts.ts` (overdue invoice,
payment delay pattern, client concentration, runway deterioration, upcoming obligation)
— and every one of them is a pure function of its inputs and a clock, so a fixed date
is enough to test it.

The engine runs **server-side on demand**: the dashboard and the alert page each call
one bounded evaluation pass while rendering (accounts with grouped balances, the
month's budgets and transactions, the connections, the due cashflows, the stored
episodes). Nothing runs in the background, and a read that could be partial — the
month series hitting its row bound — makes the rules that depend on it stay quiet
rather than accuse on half-read data.

**What triggers, exactly** (boundaries included):

- *Low balance* — the recorded balance of an account is **strictly below** the
  threshold (exactly at the threshold is not below it). An account with no recorded
  transaction is not at zero: its balance is unknown and the rule leaves it alone. A
  zero threshold applies in every currency (zero reads the same everywhere) and flags
  overdrawn accounts; a positive threshold only compares accounts in its own currency,
  because nothing is ever converted.
- *Budget overrun* — an **expense** row of the Suivi report is exceeded (`actual >
  planned`) and the overrun reaches the configured margin: the margin is compared on
  the exact percentage of the planned amount (default 0 → any overrun). Income targets
  are never "overrun". Refunds, transfers and uncategorised lines follow the Suivi
  rules, and rows in another currency are never mixed in.
- *Budget threshold* — the preventive companion of the overrun, never a second voice on
  the same situation: an expense row has reached the configured share of its planned
  amount (default 80 %) **without being exceeded yet** (`overrun ≤ 0`, so exactly 100 %
  still counts). The moment the first euro goes over, the threshold episode resolves and
  the overrun alert opens. A refund-dominated envelope (negative actual) never fires it,
  a month read in part stays silent like the overrun rule, and an untouched envelope does
  not fire even a zero threshold.
- *Unusual expense* — a single **expense** of the current month reaches or exceeds the
  threshold, in its currency. This is a fixed amount threshold, not an anomaly score.
  Transactions carrying an `externalRef` (a confirmed prévision, a salary booking) are
  excluded: machine-booked lines are expected by construction.
- *Stale integration* — the last successful synchronisation is older than the
  configured number of days (exactly the threshold old is not stale). A connection
  that never synchronised is not "stale": its data is missing, and the Integrations
  page already says so.
- *Overdue event* — a property cashflow has a due date in the past and is not settled
  (`isCashflowOverdue`, the same reading the real-estate page shows), and it is late by
  **more** than the grace period (grace 0 → the day after the due date). An unresolved
  entry still counts; its reason then says "montant inconnu" instead of a figure.
- *Overdue invoice* — an outstanding receivable (manual invoice or imported `OPEN`
  invoice) has a due day and is late by **more** days than the grace (default 0 → day
  after the due date). One alert per invoice and source; a missing due date is quiet.
- *Payment delay pattern* — at least 3 fully paid manual invoices with a due date:
  delay = max(0, last payment day − due day); the rounded half-up mean reaching the
  configured days (default 15) fires. Stripe payments are not linked to invoices, so
  they do not contribute.
- *Client concentration* — per currency, the largest known client's share of
  outstanding receivables (manual + imported OPEN): `largest / total × 100`, fires at or
  above the configured percent (default 50). Unknown-client invoices are excluded; at
  least 2 clients and a positive total are required; ties break by client name then key.
- *Runway deterioration* — per currency from the M16-04 BASE 90-day forecast:
  `runwayDays = 90 × (constated + estimated inflows) / estimated outflows`; fires when
  outflows > 0 and runwayDays is **strictly below** the configured days (default 30).
  No bank balance is read; a currency without planned outflows is quiet.
- *Upcoming obligation* — every `BusinessExpense` occurrence (charge, obligation or
  reserve) due from today through today + configured days inclusive (default 14; 0 =
  today only); one alert per occurrence and date, resolved once the date has passed.
- *Project budget overrun* (M15-06, module `micro-business`) — per project, currency
  and calendar month: the retained forecast total (M15-02, computed or overridden)
  exceeds the implied completion total of the latest manual estimate (direct cost at
  the estimate's recorded day + remaining estimate) by **more** than the configured
  margin (default 0 = any strict overrun), `overrun % = (retained − implied) ÷ implied
  × 100`. Quiet without a positive implied total, an end date or a forecast total.
- *Project margin below target* (M15-06, module `micro-business`) — per project,
  currency and calendar month, on the month to date (first day through the as-of day,
  profitability v1): the contribution margin rate `contribution margin ÷ recognised
  revenue × 100` is **strictly below** the configured target (default 20 %, 0–100).
  Quiet when the month has no positive recognised revenue.
- *Growing rework* (M15-06, module `agents`) — distinct `REVERT`/`DEFECT`/`ROLLBACK`
  signals (kind + URL) by creation instant in the workspace time zone: the current
  calendar month from its first day through the as-of day against the same elapsed days
  of the previous month (capped at that month's last day). Fires when the previous
  window has at least one signal, the current window has strictly more, and
  `(current − previous) × 100 ≥ previous × threshold` (default 50 %). One alert per
  month.
- *AI cost up, acceptance down* (M15-06, module `agents`) — per currency: AI-classified
  ledger cost (M14-07 classification, by period-start day) of the current calendar month
  through the as-of day strictly increases by at least the configured percent (default
  20 %) over the same elapsed days of the previous month AND the workspace acceptance
  rate (`ACCEPTED` ÷ runs with a known outcome, by creation instant in the workspace
  time zone) over the same two windows is strictly lower. Quiet unless the previous
  cost is positive and both windows have at least 5 known-outcome runs. One alert per
  currency and month.

The four margin-risk rules are evaluated only when enabled and their module is active;
a read that hits its bound marks the rule unavailable for the pass, so it neither fires
nor resolves its existing episodes on partial data (an inactive module likewise leaves
its stored episodes untouched). Their configuration uses the existing
`AlertRule.thresholdPercent` (no new column) and saving rules stays audited as
`alert_rules.save`. `PROJECT_BUDGET_OVERRUN`, `PROJECT_MARGIN_EROSION` and
`AI_COST_ACCEPTANCE_DROP` carry cost, margin or revenue figures: their episodes are
shown, counted and exported only with `read-internal-rates` (owner only), like the
other M15 confidential figures; `GROWING_REWORK` holds signal counts only and follows
its module. Like every alert, they are observations of the owner's own data —
never investment, accounting or tax advice.

**Duplicates and the lifecycle.** Each alert carries a fingerprint — rule + entity +
period — unique per owner, which is what suppresses duplicates: re-evaluating the same
condition refreshes the episode (`triggeredAt` untouched, inputs and `lastSeenAt`
moved) instead of stacking a second row. A dismissed alert stays dismissed while the
condition holds; when the condition disappears the episode **resolves**, and if it
triggers again later the row **reopens** as a fresh episode. Disabling a rule closes
its open episodes the same way, so re-enabling it asks anew.

**What is stored is not the sentence.** A row keeps its message *inputs* as plain
strings — amounts, names, dates, computed gaps — and the French reason is recomputed
from them at render time. A forged request can therefore never write the text a page
shows, and wording changes never need a migration. Rule configuration is one row per
kind (`AlertRule`); a missing row means defaults, amounts always name their currency
so nothing is converted, and the settings form spells out each rule's semantics
beside its fields.

## Security model

- Accounts are created by the seed script or by accepting an invitation (M8-01), never
  by public sign-up. Credentials are hashed with bcrypt; the Auth.js session is a
  signed JWT.
- Every private page, Route Handler and Server Action re-checks the session
  server-side. A valid signature is not enough: the owner row is looked up too, so a
  session that outlives a recreated database is treated as signed out (redirect to
  the login page) rather than letting the owner reach pages that read nothing and
  writes that fail on a foreign key.
- Workspaces: every session resolves exactly one active workspace (`SessionUser.workspace`,
  with the role held there) from the user's own memberships, server-side only. A user
  without any membership is refused like a signed-out one, and a workspace id the user
  is not a member of reads as "not found". The migration gives each existing user a
  personal workspace (`ws-<userId>`) as `OWNER`.
- Invitations (M8-01): an owner or admin creates a single-use link for an invited
  address, with a role it may grant (never `OWNER`) and a 7-day expiry. Only the
  SHA-256 digest of the token is stored; the link is shown once to the inviter because
  no e-mail is sent. Acceptance is bound to the address on the invitation row — the
  browser never supplies it — and a brand-new address gets its account in the same
  transaction that consumes the invitation. Expired, revoked, reused and lost-race
  links are refused with the same message. Re-inviting an address revokes its previous
  live link. Removing a member takes effect on the member's next request because the
  guard re-reads memberships; it is manager-only and audited.
- Member management (M8-01) is manager-only (`manage-members`: `OWNER` and `ADMIN`).
  An admin cannot grant admin or act on the owner, and nobody grants `OWNER` through an
  invitation or a role change. The owner is never removable or demotable through this
  path: ownership is transferred by a separate owner-only action that swaps the two
  roles in one transaction.
- Record scoping (M7-04): budget, real-estate, integration and alert records carry a
  `workspaceId`, and every repository function takes the active workspace's id
  (`user.workspace.id`) and filters on it — exports included. A foreign workspace's row
  reads as "not found". Unique constraints carry the workspace dimension (for example
  the alert `fingerprint` and the budget (category, year, month, currency) tuple).
  Child rows (loans, cashflows, snapshots, cache entries, sync runs) are scoped through
  their property or connection. See [workspace-scoping.md](workspace-scoping.md) for the
  migration and its rollback.
- Modules: the keys of `src/modules/catalog/catalog.ts` are the only ones accepted
  (`budget`, `real-estate`, `development`, `ai-costs`, `agents`, `micro-business`,
  `profitability`, `automation`, `family`). A module is active in a workspace when its
  `WorkspaceModule` row is enabled and all its prerequisites are active
  (`profitability` needs `budget` and `real-estate`). The module's Server Actions call
  `requireModule(key, permission)`, which answers 404 otherwise; its exports answer a
  404 JSON body when the module is disabled and a 403 JSON body when the role lacks the
  permission. Its pages check `hasModule` and render `ModuleDisabled` instead (a direct
  link explains the state and reads nothing). The navigation is built by the server
  layout from the active modules. Disabling only flips `enabled`: records and
  configuration stay.
  Enabling writes the activation row only. The migration enables `budget`,
  `real-estate` and `development` on every existing workspace. The seed enables the same
  default set on a new personal workspace, or the keys in `SEED_WORKSPACE_MODULES`; it
  only adds missing rows, so a module disabled later stays disabled. The dashboard, the
  alerts and the account page are not modules, but the dashboard reads and shows only the
  sections of active modules, and the alert page, banner and export hide the alerts of
  inactive ones (`ALERT_KIND_MODULES`; the stored episodes are left untouched). The
  `/modules` page lets an `OWNER` or `ADMIN` enable or disable the modules that have a
  page, with their prerequisites and what disabling hides.
- Provider tokens are encrypted at rest (AES-256-GCM, key from the environment)
  and never returned to the browser; only `hasStoredToken` is exposed.
- Provider permissions are read-only; the adapters expose no write operation.
- Exports are `no-store`, authenticated, owner-scoped and bounded, and CSV values that
  could be read as a spreadsheet formula are neutralised (see **Exports**). Every
  delivered file writes one audit entry; a file whose entry cannot be written is
  withheld.
- Personal data is never placed in fixtures, screenshots or logs. Error messages
  persisted for display contain a code, never a token or a payload.

## Responsive, dark mode and installability (UX-03)

- **No service worker, no offline cache.** The app is installable through
  `src/app/manifest.ts` and the icons in `public/icons/` only. Pages, RSC payloads and
  API responses hold personal financial data and are never stored for offline use;
  the `no-store` exports are unaffected. Adding a service worker later needs its own
  decision and a whitelist of static assets only (`/_next/static`, `/icons`), never
  HTML, RSC or `/api`.
- The proxy matcher leaves `manifest.webmanifest` and `/icons/` public, like the
  favicon: the browser fetches them without the session cookie, and they contain no
  personal data. Every other path still requires a session.
- The theme follows `prefers-color-scheme`; `color-scheme: light dark` makes native
  controls (date pickers, selects, scrollbars) follow it too, and `theme-color` matches
  the page background of each theme.
- `prefers-reduced-motion: reduce` disables every transition and animation
  (`globals.css`).
- Contrast: `src/components/contrast.test.ts` computes the WCAG ratio of the text and
  background pairs of the interface, in both themes, from Tailwind's own colour tokens,
  and requires 4.5:1.
- Wide tables keep a minimum width and scroll horizontally inside their card
  (`overflow-x-auto`), so the desktop spreadsheet layout is not squeezed on a phone.

Manual checks (fictitious data only):

| Check | Status |
| --- | --- |
| Manifest, icons and `theme-color` served signed out; private pages still redirect | Done (curl, 2026-10-22) |
| Dashboard, budget (Opérations, editable table), real estate, alerts at 375 px wide, both themes | To do |
| Installation from Chrome / Edge, then « Ajouter à l'écran d'accueil » on iOS | To do |
| Reduced motion enabled in the OS: folding chevrons no longer animate | To do |

## CSV import of bank statements

The « Importer un CSV » page (`/budget/import`) is the deliberate manual alternative to a
bank connector, which stays out of scope. The file **never leaves the browser**: it is
read with `File.text()` and parsed locally by the pure helpers of
`src/modules/budget/import.ts` (RFC 4180 essentials — quoted fields, escaped quotes,
CR/LF, BOM, delimiter detection), the owner maps the columns on a preview, and only the
normalised rows are submitted to a Server Action, which validates every field again — a
browser preview is a comfort, never a permission.

Rules, in one place:

- **dates**: `YYYY-MM-DD`, or day-first French forms (`DD/MM/YYYY`, `DD/MM/YY` → 20YY,
  `DD-MM-YYYY`, `DD.MM.YYYY`). Month-first forms are deliberately not guessed;
- **amounts**: one signed `Montant` column, or a `Débit`/`Crédit` pair
  (`credit − debit`); accounting parentheses `(45,90)` mean negative; a zero amount is
  refused (nothing to record);
- **direction**: the sign decides — negative becomes an `EXPENSE`, positive an `INCOME`.
  An import never creates transfers;
- **currency**: the destination account's, never the file's — the currency is never
  asked twice;
- **categories**: matched by exact name among the owner's categories of the matching
  kind; unknown names leave the row uncategorised and are counted in the summary, never
  invented;
- **duplicates**: *same operation date, same label (whitespace collapsed), same amount*
  — checked against the account's stored rows and within the file itself, only when the
  owner ticks the box. A mapped reference column is stored as `externalRef =
  import:{ref}`, so re-importing the same export keeps skipping the same lines even after
  a label was corrected;
- **bounds**: at most 2 000 rows per import (the page cuts and says so), a 2 MB file
  limit, and the duplicate check reads at most 20 000 existing rows in the file's date
  window — past that the import is refused with an explanation rather than checked
  partially. Only active accounts can receive an import.

## Exports

Five CSV exports leave the application, plus one global Markdown summary (see below).
Each CSV entity keeps its own Route Handler, and the
umbrella `/api/export?entity=...` selects the same builder, so both entry points share
the guards, the columns, the row bound and the audit entry:

| Route | Module | Filters |
| --- | --- | --- |
| `/api/export/transactions` | `budget` | `from`/`to`, `month` (default), `year`, `all=1`, `account`, `category`, `type`, `q`, `reconciled` |
| `/api/export/properties` | `real-estate` | `from`/`to` on the acquisition date |
| `/api/export/budgets` | `budget` | `from`/`to` (whole months) or `month` (default) |
| `/api/export/goals` | `budget` | `status`, `from`/`to` on the target date |
| `/api/export/alerts` | none (module-filtered) | `status`, `from`/`to` on the trigger instant |

They share the same guards: `requireApiUser()` first (401 JSON, no read), the owner
coming from the session and never from the query string, `Cache-Control: no-store`, and
every value passing through `toCsv` in `lib/csv.ts` — a cell starting with `=`, `+`, `@`
(or a number-compatible minus sign) is neutralised, while a plain negative amount such as
`-350.00` stays a number.

`entity` is a closed code from `EXPORT_ENTITIES`, never a path or a table name: a missing
or unknown value, including `all`, answers 400 with the supported list before any read.
The dispatch is a `switch` over that union, so no query string reaches a read outside the
catalogue.

### Date and entity filters

`from` and `to` are `YYYY-MM-DD` calendar days, both **inclusive**; internally the read
uses an exclusive upper bound (`to` + one day), the convention every other query uses. A
missing side is unbounded — `?from=2026-01-01` reads everything after that day.

A malformed day, an impossible one (`2026-02-31`) or `from > to` answers 400
(`invalid_export_filter`) instead of falling back: a `month` link with a typo may fall
back to the current month, but an explicit window must be honoured or refused, never
quietly replaced by a different period. When a window is present it wins over `all`,
`year` and `month`.

The bounds apply to the entity's own date: the operation date for transactions, the
acquisition date for properties, the target date for goals and the trigger instant for
alerts. A budget is stored per month, so its window selects **whole months**
(`from=2026-02-15&to=2026-04-02` reads February to April). Alerts are instants and a URL
carries no time zone, so those bounds are UTC days. A property without an acquisition
date is absent from a windowed file: it cannot be said to belong to the period.

Two conventions of the data apply to the files. An **unknown value is an empty
cell**, never a zero: a goal whose amount cannot be read exports blank numeric
columns plus the reason in its `note` field. **Instants are ISO 8601 in UTC** (the
alerts export), since a file loses the display time zone; calendar days stay
`YYYY-MM-DD`. The transaction export carries the reconciliation day in its own
`pointe_le` column — an empty cell is "not checked yet", a state, not a missing date.

### Row bound, truncation and memory

Large exports are **bounded, not streamed**: every read asks for `EXPORT_ROW_LIMIT + 1`
rows (10 001) and the file carries at most `EXPORT_ROW_LIMIT` (10 000) plus its header.
The extra row is never written — its presence sets `X-Export-Truncated: true`, because a
spreadsheet cannot tell a complete file from a prefix. The response is one SQL read and
one in-memory string, a few megabytes at this cap. Past it the right answer would be a
cursor and a chunked response; the header is what makes the cut visible until then. The
single-month budget export is bounded by its own shape (one row per category and
currency).

### Situation summary (Markdown)

`/api/export/summary` delivers **one Markdown document** describing the whole situation,
written first for an assistant and second for a person: the reader may be a language
model that has to reason about forecasts, recurring expenses and future salary without
guessing what a number means. The builders are `readSituationSummary`
(`src/modules/dashboard/summary.ts`, reads only) and `renderSituationSummary`
(`src/modules/dashboard/summary-markdown.ts`, pure); the route holds the guards.

The document is ordered so that the meaning comes before the figures:

1. **metadata** — generation instant, workspace, reference month, horizon, default
   currency, display time zone, scope, active modules;
2. **"Comment lire ce document"** — the conventions, stated once: exact decimals with a
   dot, a currency column instead of a formatted display, no conversion between
   currencies, signed amounts except the positive magnitudes of the realized tables
   (`Dépenses`, `Charges`, `Reste dû`), `inconnu` for a value that was never recorded, `—`
   for "not applicable", calendar days `YYYY-MM-DD` versus ISO instants, recorded versus
   planned, transfers counted by sign, and the simulated salary outside the realized
   figures until it is booked;
3. **sections table** — every section and whether it is included, empty ("aucune donnée
   enregistrée") or absent, with the reason (module inactive, or excluded by `scope`), so
   an assistant never reads a missing section as a zero;
4. **the sections** — accounts and recorded balances, the reference month's actuals and
   budget tracking, recurring series, the month's forecast with its undecided movements,
   the salary per month (simulated hours *and* the booked amount), a projected
   end-of-month balance for the coming months, the savings cushion, goals, properties,
   loans, unsettled property due dates, micro-business projects and outstanding invoices,
   integration state and active alerts.

Filters: `scope=all|finance` (default `all`; `finance` restricts the document to the
budget module — the other sections and the alerts whose rule reads another module are
left out, and the exclusion is stated), `month=YYYY-MM` (default current; a malformed
value falls back like the budgets export) and `horizon=1..12` (months after the reference
month, default 6). An unknown `scope` or an out-of-range `horizon` answers
400 (`invalid_export_filter`) before any read: a document describing another perimeter
than the one asked for is worse than no document.

Two properties separate it from the CSV exports:

- **read-only.** The Prévisions tab materialises its occurrences when opened; an export
  is not a visit, so nothing is written. The planned dates are recomputed from the series
  with `plannedOccurrences` — the function materialisation uses — and matched with the
  stored occurrences for their decision; a date without a stored row is `PENDING`, which
  is exactly what a materialisation would have written.
- **reuse, not re-derivation.** Every figure comes from the pure function the screen
  uses (`summariseForecastMonth`, `buildBudgetReport`, `computeGoalProgress`,
  `buildSavingsThresholds`, `buildSimulatedBalances`, `statementOf`), so the document
  cannot disagree with the interface.

Bounded like the CSV files (`SUMMARY_TABLE_LIMIT` = 200 rows per list, the month's
transactions at `EXPORT_ROW_LIMIT`), but a cut is reported **inside** the document
("Lecture tronquée") as well as through `X-Export-Truncated`. Owner-supplied text (a
label, a note) goes through `escapeMarkdownCell` in `src/lib/markdown.ts`, which escapes
a pipe and collapses line breaks so a stored value cannot shift a table row or open a new
block. The delivery writes one `export.summary` audit entry (`scope`, `month`, `horizon`,
section count, truncation) before the response; a file whose entry cannot be written is
withheld, like every other export.

### Download links

Every export link is a plain `<a download>`, never a `next/link` (the `ActionMenu` takes
a `download` flag and renders the item accordingly). A `<Link>` would start a client
navigation to the Route Handler; the browser keeps the current document because the
response is an attachment, but the router would record the export URL as the current
route. The next Server Action would then be posted to `/api/export/...` and answered
`405`, leaving the page stuck. The plain anchor avoids the navigation, and the single
request also keeps one download equal to one audit entry.

### Audit trail (SO-02 / M18-02)

Every security-sensitive or data-changing action writes one `AuditEvent` row: the
workspace, the actor, a stable action code, a coarse `entityType` and optional
`entityId`, the outcome (`SUCCESS`, `REFUSED` or `FAILED`) and safe metadata. The
vocabulary covers authentication and password changes, transaction creation, edition,
deletion, transfers, reconciliation and salary booking, salary rates, module toggles,
provider connections and synchronisations, exports, and the operator backup/restore
commands. There is one writer — `recordAuditEvent` in
`src/modules/audit/repository.ts` — imported by Server Actions and jobs; nothing in the
browser can reach it.

Metadata passes through `redactAuditMetadata` (`src/modules/audit/domain.ts`), which drops
a sensitive key outright (`token`, `password`, `hash`, `credential`, `email`, `label`,
`amount`, `url`, …), drops a credential-shaped value even under an innocent key, and
replaces other free text with `[redacted]`. An entity identifier that is really free text
or a credential is dropped as well. The trail therefore carries references, counts
and calendar days only: it never becomes a second copy of the ledger. Denials store a
denial code at most (`INVALID_CREDENTIALS`, `NOT_FOUND`, …), never the submitted address
or password.

Two failure policies share the one helper. An export is written **before** the response:
a failed write answers 500 and withholds the file, because an export the trail does not
know about is worse than an export delayed by a database error. A writer that has already
committed a change uses `recordAuditEventSafely`: it logs the error type without the
payload and never disguises a committed ledger row as a failed action. A refused export —
an invalid window or an unknown `entity` — is not recorded: it reads nothing, and logging
every malformed link would let a client fill the trail.

The `/audit` page reads one bounded page of the session workspace's own rows, most recent
first. It is a Server Component: there is no Server Action, Route Handler or client form
that updates or deletes an `AuditEvent`, and an invariant test pins both the single insert
site and the absence of any other mutation.

Retention (DR-05): entries are kept for 365 days (`AUDIT_RETENTION_DAYS`).
`npm run db:cleanup` calls `cleanUpAuditEvents`, which deletes by `workspaceId` and
`createdAt` only, workspace by workspace, and is safe to re-run. This operator job is the
only deletion path in the repository; nothing schedules it from the web process.

## Synchronisation

`synchroniseConnection()` performs one run: it loads the connection, decrypts
the token, calls the provider adapter and upserts the snapshots. It is
idempotent — snapshots are keyed by `(connectionId, externalId)`.

There is no permanent loop in the web process: a run is triggered by a scheduler
outside it (see `README.md`). A manual "Synchroniser" button calls the same
function for convenience.

A failure keeps the previous `lastSyncedAt` and stores a safe error code, so the
interface can show "synchronisation failed" instead of an empty dashboard.

### Run history, freshness and retention

Every attempt that starts is recorded as a `SyncRun` row and closed in every outcome:
`SUCCESS`, `PARTIAL` (some repositories were left unread — by the run bound or a
provider refusal) or `FAILED`. `fetched`, `created` and `updated` count provider items
and snapshot rows; `skipped` and `failed` count repositories, the unit the run bound
and provider refusals operate on. Only safe error codes are stored, never a token or a
response body.

Transient failures are retried with bounded backoff (network errors, HTTP 429,
HTTP 5xx, and a spent GitHub quota reported as 403): three attempts by default, a
capped wait, and the provider's `Retry-After` honoured unless it exceeds the cap.
Authentication, permission and not-found refusals are never retried. The retry count
is stored on the run and displayed with it.

Freshness: a successful synchronisation older than 24 hours (`STALE_AFTER_HOURS`) is
displayed as stale, on the integrations page and on the dashboard. An empty success
reads "réussie — rien à lire", not a quiet success, and a `RUNNING` row left behind by
a stopped process reads "interrompue" rather than "en cours".

Retention: run history is kept for 90 days (`SYNC_RUN_RETENTION_DAYS`), with the most
recent successful run of each connection always retained so freshness survives a long
pause. `npm run db:cleanup` applies the policy — bounded, owner-scoped, safe to re-run
and never scheduled from the web process. Snapshots are current state rather than
history: a run replaces them, so they are not subject to this retention.

### Issues: an explicitly bounded run

A run also fetches the open issues and pull requests of the tracked repositories,
for the providers that expose them (GitHub; see the GitLab adapter for why it is
deliberately excluded). Issues cost one request per repository, so the run is
bounded on purpose: repositories are ordered by recent activity and only the most
recently pushed ones are queried, with a fixed page size each. A repository that
was not read is reported as such after a manual run — never as "nothing is open".

Milestones are read from the same repository selection, one more request each, so the
issue list and the milestone list always describe the same scope.

A single unreadable repository (renamed, moved, deleted) is counted and skipped:
it must not cost the others. A quota or a revoked token fails the whole run
instead, because a partial issue list would look complete.

Closed issues are deleted at the next run **per repository read in full**: the issues
of that repository the provider no longer reports as open go, and every issue of a
repository that is no longer tracked goes too. A repository answered 304, skipped by
the bound or refused by the provider keeps its rows — they are current (304) or
unknown, never "closed". Milestones follow the same rule.

### Conditional requests (DA-04)

The per-repository issue and milestone requests are **conditional**: the validators
GitHub returned last time (`ETag` → `If-None-Match`, `Last-Modified` →
`If-Modified-Since`) are sent back, and a `304 Not Modified` means the stored rows of
that repository are current. They are then neither re-normalised nor rewritten; only
the check is recorded. GitHub does not count a 304 against the primary rate limit,
which is what makes frequent runs cheap. The fetch bounds are unchanged.

Validators live in `ProviderCacheEntry`, one row per connection and resource, keyed by
`cacheResourceKey` = cache version + exact request URL. They are a separate table
rather than fields on the snapshot tables because the cached resource is a *list* per
repository, which may have no snapshot row at all (a repository with no open issue).
No payload is cached: the rows stay in the snapshot tables. Each entry carries two
instants, displayed in « Requêtes conditionnelles » on the integrations page:
`checkedAt` (last successful check, 200 or 304) and `changedAt` (last time its rows
were written from a full answer).

Validators never vouch for data that is not there:

- They are stored **after** the rows they describe (`saveCacheChecks` runs once
  `saveIssues` / `saveMilestones` returned). A run that fails halfway keeps at worst an
  old validator for old rows.
- A full answer replaces the validators, with nothing when it carried none or carried
  a malformed one, so a stale validator is never kept. A repository whose answer failed
  normalisation records no check at all.
- A 304 to a request that sent no validator is an invalid response, not "unchanged".
- Stored metadata that is malformed is not sent, and an entry whose rows were last
  written more than `CACHE_MAX_AGE_DAYS` (7) days ago is **expired**: no validator is
  sent and the resource is read in full, so every resource is re-read at least weekly
  whatever the provider says. The page shows such an entry as expired, not current.

Invalidation:

- *Connection removal* — entries cascade with the connection.
- *Token change* — saving a connection (`upsertConnection`) deletes its entries: a new
  token may see other repositories, and GitHub validators depend on the credentials.
- *Bounds change* — the request URL carries `per_page` and the filters, so a changed
  bound produces a new key and the old validator is never matched; the orphaned entry
  stops being checked and is dropped after `CACHE_MAX_AGE_DAYS`.
- *Schema or normalisation change* — bump `CACHE_VERSION`: every key changes and the
  next run reads everything in full.
- *Repository no longer tracked* — its entries are dropped at the next run.

Not conditional: the project listing (paginated and sorted by last update, so a page's
validator says nothing about the next page, and pruning projects needs every page),
and GitLab (only its project listing is read).

Cache validators are not secrets — they are opaque tags of public-to-the-token
responses — but they are still read and written server-side only, scoped through the
owner's connection.

### CI status (DA-03)

GitHub Actions runs are read from the **same bounded repository selection** (at most
20 repositories, most recently pushed first), with one request each:
`GET /repos/{owner}/{repo}/actions/runs?per_page=20`, newest first. A run therefore
costs at most 20 more requests on top of projects, issues and milestones — well under
the hourly quota of an authenticated token. No other endpoint is called: no jobs, no
logs, no timing, no re-run (the integration stays read-only; re-running happens on
GitHub).

The token needs read access to Actions (`actions:read` on a fine-grained token; a
classic `repo` token already covers it). Unlike issues, a refused CI read **never
fails the run**: a token may read issues without the Actions permission. A 401/403, a
404 or an unexpected payload is recorded per repository (`ProjectSnapshot.ciError`,
safe code only) and the repository is displayed as *CI indisponible* with the reason.
Only an exhausted quota stops the run, as everywhere else, since every following
request would fail the same way.

Stored per run (`CiRunSnapshot`), and nothing else: workflow name, branch, status,
conclusion, link, start and last-update instants. The card, on the integrations page,
shows the **latest run of each workflow**, most recently started first
(`buildCiOverview`), so the last runs read first; ties fall back to repository and
workflow name. Failures are not sorted to the top: a notice above the table counts the
workflows whose latest run failed, so an older failure stays visible. Outcomes:

- *Échec* — conclusion `failure`, `timed_out` or `startup_failure`.
- *En cours* — any status other than `completed` (queued, waiting, in progress).
- *Autre* — completed but neither success nor failure (`cancelled`, `skipped`,
  `neutral`, `action_required`…), reported as it is rather than counted as either.
- *Réussi* — conclusion `success`.

Duration is `runUpdatedAt − startedAt` for a completed run: wall-clock time from start
to the provider's last update, which includes queueing between jobs — not billed time.
`startedAt` is `run_started_at` (the latest attempt), or `created_at` on payloads
without it. Three repository states are kept apart and none of them reads as green:
*CI indisponible* (read refused), *aucune exécution récente* (read, empty page), and
*not read* (`ciCheckedAt` null: outside the bounded selection). A repository outside
the selection on a later run keeps its last read, displayed with the last read date.

**GitLab pipelines are not read** in this first pass: the GitLab adapter returns
`supported: false`, and the card says how many GitLab projects that leaves out.

Retention (DR-05): CI runs are current state, not history. Each read replaces the
runs of that repository with the page just fetched, a refused read drops them, and
runs of repositories no longer tracked are dropped, so the table is bounded by
construction (repositories read × 20 rows) and `db:cleanup` does not need to touch it.
DA-04 can reuse the adapter method as is: it is a single bounded request per
repository whose result is already normalised to the stored fields.

### Delivery history (M14-02)

GitHub pull requests, releases and deployments are read through the **GraphQL API**,
one query per repository on the same bounded selection as issues
(`src/modules/integrations/github-delivery.ts`, query in `github-delivery.query.ts`). REST would need one request per pull
request for its files, reviews and commits; GraphQL returns them in one read-only
`query` (no mutation is ever sent, the token stays read-only).

What is read, per repository and per run: the 50 most recently updated pull requests,
keeping those updated in the last **90 days**; per pull request at most 100 files
(path and line counts), 30 reviews (author, verdict, instant), 50 commits (SHA, author
login, instant) and 10 closing issue references; the 20 most recent releases and
deployments created in the window. Comments are **counted only**. Never read: pull
request descriptions, comment or review text, commit messages, diffs. A cut child list
sets `childrenTruncated`; the provider's counters (`changedFiles`, `commitsCount`,
`reviewsCount`) stay exact.

Errors: a refusal or a GraphQL error on one repository (`NOT_FOUND`, `UNAUTHORIZED`,
`INVALID_RESPONSE`) is recorded for that repository, keeps its earlier history and
counts as failed, so the run reads as partial. A spent quota (HTTP 403/429 or GraphQL
`RATE_LIMITED`) stops the run. Storage is idempotent: rows are keyed by
`(connection, externalId)` and a pull request's children are replaced with it in one
transaction. GitLab returns `supported: false` until M14-03.

Retention: this is history, unlike CI runs and open issues. `npm run db:cleanup`
deletes pull requests whose last provider update is older than **395 days** (13
months, `DELIVERY_RETENTION_DAYS`; files, reviews, commits and links cascade), and
releases and deployments created before the same cutoff.

### Agent run links (M13-04)

An agent run is linked to pull/merge requests through `AgentRunPullRequest`, and to
reverts, defects and rollbacks through `AgentRunSignal` (URL only). Ingestion matches
a run's `deliveryLinks` to pull requests stored in the same workspace; a URL with no
stored target stays a raw delivery link. There is no UI yet.

These rows record an **association, never causality**: no field says a run caused a
defect or a revert, and the interface must phrase links as "associated with"
("associé à"), never "caused by". Review cycles are not stored: they are derived from
the linked pull request's reviews (M13-05), which a re-sync replaces.

Deletion: a pull request link cascades when delivery retention prunes the pull request
(M14-02), while its raw URL remains in `deliveryLinks`. Signal URLs persist with the
run because no stored entity exists (or survives) for them.

### Agent performance (M13-05)

The `/agents` page (module `agents`) reports one group per agent version and task
class; `UNKNOWN` is its own visible class. Runs are read newest ingestion first, at
most 10,000 per report; the page says when that bound was hit.

Run-level definitions:

- **Success**: `result = SUCCEEDED` over runs whose technical result is known.
- **Acceptance**: `outcome = ACCEPTED` over runs whose outcome is not `UNKNOWN`;
  `PARTIAL` is not accepted.
- **Cost per success**: per currency, the median of each successful run's summed
  linked `CostEntry` amounts. A success with no cost in that currency is unknown and
  excluded, never zero. Currencies are never converted or mixed.
- **Duration**: seconds between `startedAt` and `endedAt`, both known.
- **Retries**: known `retries` values.
- Median: middle value, or the average of the two middle values.
- A rate or median with fewer than **5** known values is `insufficient`: the value is
  withheld instead of presented as a trend. Zero known values is `no-data`.

Pull requests are reported once each, never per run: review cycles (reviews in
`CHANGES_REQUESTED`), rework (commits committed after `firstReviewAt`) and defects
(distinct `DEFECT` signal URLs) may be shared by several runs and agents. A truncated
review or commit list makes the corresponding figure unknown. Defect signals with no
linked pull request are counted separately. The page restates that a link is an
association, never causality.

`initiator` is never selected or grouped: no per-developer ranking can be built from
these reads.

### Agent cost coverage (M15-04)

The `/agents` page also shows a « Couverture des coûts d'agents » section when the
role holds `read-internal-rates` (owner only; other roles see « Indisponible » and no
confidential query runs). `initiator` is never read; there is no per-agent or
per-person figure. Coverage is presented as a **ratio** between project revenue and
agent cost — never a causal return on investment, never revenue attributed to an
agent. Formulas are shown next to the metrics (module `agents`, pure functions in
`modules/agents/coverage.ts`):

- **Coverage** = recognised revenue (profitability rules v1, lifetime to the as-of
  day) of the projects with a positive attributed agent cost ÷ that attributed agent
  cost, per currency, never converted. Agent cost is the distinct set of ledger
  entries linked to runs (an entry linked to several runs counts once), attributed by
  profitability rules v1 (allocations first, remainder to the entry's project); the
  unallocated share is reported separately and stays outside the ratio. Per-project
  lines (revenue, agent cost, ratio) are listed as drill-down. The revenue and the
  project register are read only while the `micro-business` module is active; when it
  is inactive the coverage is not computed (the other metrics remain). When the
  revenue read exceeds its bound the coverage is hidden with an honest notice.
- **Cost per accepted task** = sum of linked run costs (each run's linked entries)
  ÷ number of runs with outcome `ACCEPTED`, per currency, rounded half-up to the cent.
- **Cost per merged change** = the same run spend ÷ number of distinct pull requests
  with state `MERGED` linked to runs.
- **Rework ratio** = distinct `REVERT`/`DEFECT`/`ROLLBACK` signals (kind + URL)
  associated with runs ÷ number of distinct merged pull requests linked to runs,
  shown as a ratio and a percentage.

Runs are bounded like M13-05 (newest 10,000; the page flags a truncated read). Each
metric carries its sample (projects for coverage, accepted runs, merged pull
requests); below **5** samples the value is withheld and flagged « Échantillon
insuffisant »; zero eligible sample reads « Aucune donnée », never zero.

### Agent policies and overrides (M13-06)

An `AgentPolicy` is the current guardrail of one agent: a declarative allowed-model
list and optional per-agent alert percentages. It is mutable and audited, not
versioned, so it cannot reconstruct what applied to a past run; the immutable
`AgentVersion` remains the agent's own configuration.

The spend ceiling is **not** stored on the policy: it is an `AiBudget` row with
`dimension = "agent"` and `dimensionValue = agentId`, written through the M12-03
repository. It keeps the calendar-month and per-currency rules, and the existing
`AI_BUDGET_THRESHOLD` / `AI_BUDGET_OVERRUN` alerts watch it. A policy percentage
overrides the workspace `AlertRule` for that agent; a `null` percentage falls back to
the workspace rule. A policy can exist only through server-side repository calls
(there is no management UI yet), and the caller must hold the `agents` write
permission; the repository itself checks only workspace membership.

An `AgentPolicyOverride` records an exception (`CEILING` or `MODEL`) with a mandatory
actor, reason and optional day range. It is audited (`agent.override_create`), but it
never silences an alert: no gateway executes agents, so nothing is enforced today. A
future gateway must look for an active override row; today the row is evidence and
history, not a bypass. Policy and ceiling writes are audited as `agent.policy_write`
and `agent.ceiling_write`.

There is no per-model budget: the cost ledger has no model column.
### GitHub Actions usage and cost (M14-04)

Actions billing is **optional**: it needs an organisation and a billing/administration
read permission broader than the integration's `repo:read`, `actions:read` and
`deployments:read`. A 403/404 stores an `ActionsBillingSnapshot` with
`state = NOT_AUTHORISED`, never a zero. A personal connection has no billing row.

Provider totals (`totalMinutesUsed`, `includedMinutes`, `paidMinutesUsed`, the OS
breakdown and any spending limit) are `OBSERVED` and cover the whole organisation.
The optional enhanced usage report supplies per-repository minutes when available.
When it is absent, per-repository usage is derived from jobs: each job is rounded up
to the minute and multiplied by the OS factor (Linux 1, Windows 2, macOS 10).

Per-repository costs use `CiMinuteRate` (per connection, OS and effective date), never
hardcoded GitHub prices. Without a rate the usage is stored but no amount is invented.
Derived entries are `DERIVED`, `DRAFT`, and keyed by a deterministic `importKey`, so a
re-sync updates the amount instead of duplicating it; finalized entries are never
overwritten. Only `REPOSITORY` project mappings apply to aggregate usage; unmapped
usage stays unallocated and visible.

Reconciliation compares the provider's paid minutes with the derived billable minutes
for the same period. The total covers the whole organisation while jobs cover the
tracked selection, so a positive gap is expected and reported (`reconciled`, `gap`,
`not-authorised`, `no-derived`), never forced to zero. Jobs are read for at most five
completed runs per repository per sync; runs outside that bound have unknown jobs,
not jobless runs.

### GitLab compute usage (M14-05)

GitLab usage is read from two sources: jobs of the bounded pipeline selection for the
tracked projects (duration, runner description, shared/self-hosted flag), and the
optional namespace usage quota. The quota request requires the connection owner (a
group path); a 403/404 stores an explicit `NOT_AUTHORISED` `CiUsageSnapshot`, never a
zero. A self-hosted instance without the endpoint simply reports not authorised.

`CiMinuteRate` is now a generic runner-class rate: `runnerClass` is an OS code on
GitHub or a configured runner description on GitLab, `kind` is `SHARED` or
`SELF_HOSTED`, and `factor` applies the minute multiplier. The M14-05 migration renames
the old `os` column and marks existing rows `SHARED` with factor 1, so GitHub Windows
and macOS factors must be configured explicitly.

Cost actuality follows the runner kind: a shared-runner rate produces `DERIVED`
entries; a self-hosted rate produces `ESTIMATED` entries, because no invoice exists.
Without a matching rate the usage is stored but no amount is invented. Only
`REPOSITORY` mappings attribute aggregate compute usage; unmapped usage stays
unallocated. Jobs are read for at most five completed pipelines per project, so older
pipelines are unknown, never jobless.

Reconciliation compares the provider's reported namespace/plan minutes with the
derived billable minutes; the provider total covers the whole plan while jobs cover
the tracked selection, so a positive gap is expected and shown.

### Time entries (M14-06)

`TimeEntry` is the canonical, provider-neutral time record: connection, provider,
source id, repository, optional merge-request number, provider person id, optional
workspace member id, optional project id, spent date and `durationMinutes`. Durations
are whole minutes, rounded up from the source seconds; zero-second timelogs are
skipped. GitLab timelogs are mapped from the raw `TimeEntrySnapshot` rows stored by
M14-03, never re-fetched.

A person is linked only through an explicit `TimePersonMapping`; without it
`personUserId` stays NULL. A project is resolved through a `REPOSITORY` mapping only:
a timelog carries no branch, label or milestone. Unmapped time stays unallocated and
visible. Re-ingestion upserts by `(connection, external id)`, so a re-sync creates no
duplicate and a later mapping change refreshes the row.

Person-level reads require the owner-only `read-internal-rates` permission; the module
enforces nothing itself, like every repository, and the calling page/action must check
it. Map writes and deletes are audited (`time_person.mapping_write` and
`time_person.mapping_delete`). Toggl, Clockify and Harvest are not implemented; they
will call the same `TimeEntryInput` contract.

### Engineering cost dashboard (M14-07)

`/engineering` (module `development`, second navigation entry) shows one calendar
month, per currency, never converted. Every figure carries a state and the page
repeats the formulas.

Ledger classification counts each entry once, in this priority order: CI/CD
(`importKey` starts `ci-usage:` or tag `ci`), AI (`sourceProvider` is a known AI
provider or tag `ai`), cloud (tag `cloud`), SaaS (tag `saas`), then unclassified. The
category totals reconcile with the ledger total per currency; a truncated read makes
the reconciliation partial.

- **Labour**: minutes of `TimeEntry` × the monthly `InternalCostRate` ÷ 60. Without a
  rate for the month, the minutes stay visible and the amount is unknown. The query is
  never made without `read-internal-rates`; the page then shows “masqué”.
- **AI / CI/CD / cloud / SaaS / unclassified**: sums of the classified ledger entries.
- **Failed/rerun waste**: union of failed/cancelled jobs and jobs with `runAttempt > 1`;
  billable minutes × configured runner factor × rate. No rate leaves the job counted
  but its amount unknown.
- **Rework**: distinct `(kind, url)` REVERT/DEFECT/ROLLBACK signals in the month, plus
  the cost of each linked run once. The `agents` module must be active.
- **Cost per accepted task**: linked costs of accepted agent runs ÷ accepted-run count,
  per currency.
- **Cost per deployment**: CI/CD ledger cost of the month ÷ deployments in the month,
  per currency.

No per-developer ranking or productivity scoring exists. The month selector defaults
to the current UTC month; entries count by `periodStart`, like the AI cost overview.

### GitLab delivery, CI and time (M14-03)

GitLab reads are authorised per connection with the owner and recorded in
`src/modules/integrations/gitlab.ts`. The token needs `read_api`; self-hosted instance
URLs are respected; reads cover only the projects returned by the same run's
`listProjects`, bounded like GitHub. Now enabled: open issues, every milestone,
merge requests updated in the 90-day delivery window, pipelines and deployments.
Never read: descriptions, discussions, notes, commit messages, diffs, pipeline logs
or artifacts.

Merge requests map to the existing `PullRequestSnapshot` and children; pipelines to
`CiRunSnapshot`; deployments to `DeploymentSnapshot`. Commits keep only SHA and date
(GitLab exposes a name and an email, not a login, so `authorLogin` stays `null`).
Approvals map to `PullRequestReview` rows with `state = APPROVED`; GitLab has no
`CHANGES_REQUESTED` verdict, so review cycles mean approval cycles. Closing-issue
references are metadata only.

Line and file counts require the diff endpoint, which is out of scope: `additions`,
`deletions` and `changedFiles` are **nullable** and stay `null` for GitLab, never `0`.
`changedFiles` uses `changes_count` when present (a `1000+` value is kept as 1000, a
lower bound). No `PullRequestFile` rows are created.

Timelogs map to raw `TimeEntrySnapshot` rows (M14-03), keyed by the provider timelog
id so a re-sync updates instead of duplicating. The free-text summary is never stored;
the provider user id, minutes and spent date are kept for M14-06's canonical model.
`pruneDeliveryHistory` deletes them by `spentAt` with the same 395-day cutoff.

A refused repository is recorded as unavailable and makes the run partial; a quota or
a revoked token stops the run.

## Architecture invariants (UX-04)

`src/invariants/` asserts the rules the architecture rests on, each with valid and
invalid states and a negative control that proves the check can fail. The suite is
deterministic (fixed seeds, `seededRandom` in `helpers.ts`), network-free and
database-free, and uses fictitious values only. No property-testing dependency: the
seeded generator is enough, at the cost of no automatic shrinking of a failing case.

| Invariant | Test |
| --- | --- |
| Owner scoping: every repository function opens with a query scoped to `workspaceId` (M7-04) or `userId` | `owner-scoping.test.ts` (fake client records the first queries; exemptions listed with their reason) |
| Exact money, month windows that tile the calendar | `money.test.ts` |
| Cashflow amount XOR linked transaction, counted once | `ledger.test.ts` |
| Cost allocations conserve every cent (largest remainder, sign of credits) | `ledger.test.ts` and `src/modules/ai-costs/allocation.test.ts` |
| Transfers count by sign; the volume is a subset, never extra | `ledger.test.ts` |
| Idempotent synchronisation, pruning only after a complete run | `sync-idempotence.test.ts` (real save functions, in-memory tables) |
| Plain DTOs for client forms | `client-boundary.test.ts` |
| No `Decimal` or `Date` in client props; no server-only import in a client module | `client-props.ts` (compile time, `npm run typecheck`) and `client-boundary.test.ts` |

A new repository function must be owner-scoped or be added to `NOT_OWNER_SCOPED` with
its reason; a new `"use client"` file must be added to `ClientModules` in
`client-props.ts`. Both omissions fail the suite.

## System diagnostics (SO-03)

`/diagnostics` (linked from the **Compte** page) answers the operational questions
inside the product, read-only. It calls `requireUser()` first, renders server-side and
is `force-dynamic`; there is no unauthenticated health endpoint.

`src/modules/diagnostics/run.ts` runs the probes, `checks.ts` turns each observation
into `ok | warning | error`, a fixed French message and the action to take. A probe
that fails returns null instead of throwing, so one broken part never hides the others
and no raw error (which could quote a connection string) reaches the page.

| Check | Source | Never shown |
| --- | --- | --- |
| Database | `SELECT 1`, 3 s timeout | the connection string |
| Migrations | failed rows of `_prisma_migrations`; pending = names in `prisma/migrations` (copied into the image) not applied | — |
| Encryption key | presence and `decodeEncryptionKey` validity | the key, even partially |
| Session secret | presence and the `getServerEnv()` length rule | the secret |
| Providers | status, last synchronisation, stored safe error code, instance host | tokens, URL paths |
| Last backup | timestamp in the newest `dashboard-*.dump` **file name** under `BACKUP_DIR` (compose mounts `infra/backups` read-only) | dump contents |
| Version | `package.json`, plus `APP_VERSION` when set (characters `[A-Za-z0-9_.-]` only) | — |

What it cannot see, it says (a warning), rather than reporting a reassuring "ok": a
migration folder or a backup folder that is not visible from the running app. Backup
age is not restorability: that verification is SO-04.

## Not implemented in this base

- No bank connector, no payment, no accounting or tax advice. The CSV import is
  manual and deliberate; nothing polls a bank.
- No writing to GitHub or GitLab.
- Transactions are editable **in place** on the operations table (Enter saves, Escape
  cancels; notes stay in the full form) and creatable, duplicatable and deletable;
  budgets, goals and recurring series can be edited and deleted; accounts can be
  renamed, retyped, archived and restored; categories can be renamed, merged and
  deleted, each with its usage counts shown first. Properties and cashflow entries
  still cannot be edited or deleted from the interface.
- No document/attachment storage.
- The `ai-costs` module persists cost entries and allocations. Its only page is the
  read-only overview `/ai-costs` (M12-01): spend per currency and actuality for the
  current calendar month (an entry counts in the month its period starts in), cycle
  progress and per-source freshness. Budget, forecast, requests, token classes and
  cache rate read "not connected" until M12-03, M12-04 and the M11 adapters land.
  The `?tab=explorer` view (M12-02) filters the ledger by provider, project, client,
  developer, repository, agent, environment and period (URL-driven, AND-combined,
  unknown values ignored), groups by one dimension and pages the source entries (50
  per page). It filters on the entry's own dimensions, so its unfiltered total over
  the cycle equals the overview's; allocations are not attributed yet (M9-03), and the
  ledger has no model or API-key column to filter on.
  The `?tab=budgets` view (M12-03) stores monthly AI caps (`AiBudget`) for the whole
  workspace or one provider, project, client, developer or agent, each in one
  currency (never converted). Two alert kinds reuse the alert engine:
  `AI_BUDGET_THRESHOLD` (preventive, default 80 %) and `AI_BUDGET_OVERRUN`, which takes
  over past the cap and resolves the threshold episode. A budget with no entry in its
  scope this month stays quiet. Budget and alert-rule changes are audited
  (`ai_budget.create`, `ai_budget.delete`, `alert_rules.save`). There is no per-model
  budget (no model column) and no spend cut-off.
  The `?tab=subscriptions` view (M12-05) is the subscription register
  (`AiSubscription`): provider, plan, seats × seat price, cadence (monthly, quarterly,
  yearly, the recurring forecasts' calendar rules), included allowance, owner and an
  optional allocation policy (seat, percentage or revenue — the kinds that need no
  typed measure). Each due renewal is booked once (`AiSubscriptionRenewal`, unique per
  date) as a DERIVED entry tagged `subscription`, covering the paid period, then split
  by the policy. Booking runs when the page renders and after a save; it is
  idempotent. Cancelling stamps `cancelledOn` (first unbilled day) and keeps every
  booked renewal. The tab shows the core formula per currency: metered usage (entries
  without the tag) + subscriptions (tagged entries). Overage is metered spend of the
  same provider and currency over the current period beyond the allowance; no metered
  entry reads "no data". Editing a subscription is not supported: cancel and declare a
  new one.
  The overview's billing-cycle forecast (M12-04, `forecast.ts`) is always labelled
  estimated, per currency and never converted: metered spend to date + daily rate ×
  remaining days + subscription renewals booked this cycle + renewals the register
  schedules before its end. The daily rate is the metered spend of the last 14 days
  (today included, by entry period start) divided by 14; fewer than 5 days with metered
  spend in that window reads "insufficient data" and shows no total. Metered usage
  follows the calendar month for every provider (the ledger has no per-provider invoice
  cycle); subscriptions renew on their own day, a renewal on the month's last day
  counting in that month. The forecast card lists every assumption.
  There is no cost entry UI, no import, no provider synchronisation, no exchange-rate conversion and no
  profitability calculation yet. Finalization is per entry, not a separate
  period-closing record: every entry of a period must be finalized to close it.
- GitHub Copilot (M11-08, `src/modules/integrations/copilot.ts`) is read with a classic
  `read:org` token (fine-grained: "View Organization Copilot Metrics"; the seat
  endpoints also need organization owner rights). It stores, per organization and UTC
  day, the seat breakdown (`CopilotSeatSnapshot`, reconciled exactly with a count of
  GitHub's seat list) and the `organization-1-day` usage report (`CopilotUsageDay`,
  including third-party agents with GitHub's stable `agentId`). Reports are NDJSON
  files behind signed links, fetched without the token; they exist from 2025-12-12 and
  land about two UTC days late, and a day without a report stays absent. No member
  login is stored and no figure is shown per member. Copilot exposes no price, so the
  adapter implements no `listCosts`: its cost comes from the GitHub invoice. The
  "GitHub Copilot" card on `/ai-costs` labels every figure as activity, never
  productivity. No scheduled synchronisation calls `importCopilotUsage` yet, and the
  token is passed per call until M11-05 stores it.
- The `micro-business` module ships clients and projects only: no revenue entry,
  invoice, credit note, payment, rate card or business expense exists yet (M10-02 and
  later). No client or project is deleted, only archived.
- Billing provider imports (M16-02) have no page or scheduled synchronisation yet;
  invoice-to-project matching (M16-03) has its Rapprochement page, but imported snapshots
  are still not written into `RevenueDocument` automatically. There is no legacy billing
  CSV import, no reassignment action after a decision, and a metadata change after an
  automatic match is not re-evaluated. Stripe charges and refunds carry no invoice link
  in the pinned API version: `invoiceExternalId` stays `null`, never guessed from
  metadata.
- The 30/60/90-day cash forecast (M16-04) reads no bank balance (no bank connection by
  scope) and its assumptions are kept in the URL, not persisted. Stripe payments cannot
  contribute to the observed payment delay (no invoice link and no paid date is stored).
  Manual and imported invoices are not deduplicated, nor are accepted quotes and
  invoices; the page warns when those sources coexist. Cash planning alerts (M16-05) are
  evaluated on the same on-demand refresh as the other alert rules, not in the
  background; runway is based on the forecast's inflows/outflows rather than a bank
  balance, and concentration ignores invoices without an identified client.
- The integrations page triggers a synchronisation on demand; no scheduler entry
  point (cron unit, platform job) ships with the repository yet.
