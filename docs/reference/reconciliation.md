# Reconciliation

Reconciliation here means comparing two independently recorded views of the same money
and **showing the gap** instead of forcing them to agree. A variance is data; a
tolerance is explicit; an incomplete read stays `INCOMPLETE` rather than becoming a
zero. This page lists every reconciliation mechanism in the product.

## Budget: per-row statement check

The « Pointer » button on the operations table sets `reconciledAt` on one transaction
to the day it was checked against a statement. It never changes the amount, date,
account or label; clearing it removes the day. The state has its own filter
(`toutes` / `non pointées` / `pointées`) and its own CSV column `pointe_le` (empty means
not checked, a state — not a missing date). A transfer pair has one tick per leg.
Every reconciliation or clearing writes an audit entry.

## Bank import (finAPI AIS)

Insert-only and idempotent; see
[Bank connections](../operations/bank-connections.md) for the operator procedure.

- Only **booked** transactions are imported. Pending transactions and zero-amount rows
  are counted/skipped, never inserted.
- A row's duplicate identity is the external reference when present and the CSV
  identity otherwise: **operation date + normalised label + signed amount**.
- An existing row is never updated. Deleting an imported row writes a tombstone
  (`BankIgnoredTransaction` with its external reference and a safe reason) so it is not
  reimported. Disconnecting keeps imported transactions.
- One run per connection at a time, at most four provider updates per connection per
  UTC day, manual refresh cooldown 60 seconds; a `401`/`451` marks the connection
  `REAUTH_REQUIRED` and stops further runs until reauthorisation.
- Known limitation: a transfer between two linked accounts arrives as two separate
  rows (one income, one expense) and is never merged silently.

## Manual CSV imports

| Import | Duplicate identity | Other rules |
| --- | --- | --- |
| Budget statements (`/budget/import`) | Same operation date + label (whitespace collapsed) + amount, checked against stored rows and inside the file when the owner ticks deduplication; a mapped reference becomes `externalRef = import:{ref}` | Signed amount (`Débit`/`Crédit` → `credit − debit`; parentheses negative); sign decides `EXPENSE`/`INCOME`, never transfers; account currency wins; categories matched by exact name of the matching kind, unknown names stay uncategorised and counted; max 2 000 rows / 2 MB / 20 000 existing rows in the window; preview in browser, server revalidates everything. |
| AI costs (`/ai-costs/import`) | Source + reference when present, else fingerprint of period, currency, amount and label hashed into unique `CostEntry.importKey` | Up to 10 decimals read exactly then rounded half-up to the cent once; zero refused; currency from the row or mapping default, never converted; preview then import; max 2 000 rows. |

## AI provider import vs provider totals

`importAiProvider` (`src/modules/ai-costs/ai-import.ts`) reads grouped cost lines (and
usage when the adapter supports it), upserts them by `(connectionKey, externalId)` so a
re-run never duplicates, then—**only when the cost read completed**—compares the stored
lines of the window with the provider's own window total (`reconcileTotals`,
`src/lib/reconciliation.ts`).

- Tolerance: **0.01 per currency for the whole window**, absolute (not relative), so a
  large month cannot hide a missing line. A currency present on one side only is
  compared against zero.
- Status: `RECONCILED` when both sides were fully read and every currency is within
  tolerance; `MISMATCH` when a currency exceeds it; `INCOMPLETE` when either side was
  cut (partial read, max pages, rate limit or missing provider total). Cursor is kept
  on a partial read to resume without gaps.
- Provider totals are observed as reported; no conversion happens here. Cursor has no
  independent window total, so its reconciliation stays `INCOMPLETE`.
- The audit entry records counts and codes only, never an amount or key. The same
  mechanism reconciles Stripe cash (below).

## AI provider invoice reconciliation (M11-06)

`/ai-costs/reconciliation` shows three figures for one provider period and never lets
one overwrite another: the **estimate** (`CostEntry` ESTIMATED with a `PROVIDER`
source), the **provider-reported cost** (`AiCostLine` buckets starting inside the
invoice's inclusive UTC days) and the **invoice** (metadata typed by hand, never the
document).

- `P` = provider-reported lines of the period, summed per currency at full precision,
  converted with the invoice's rate snapshot when the currency differs, rounded half-up
  to the cent **once**. A currency without a usable snapshot is unconvertible.
- `USAGE` lines are compared with `P`: `usage variance = USAGE − P`; matched within
  **0.01**.
- `CREDIT`, `DISCOUNT`, `TAX` and `FX` lines are classified adjustments explaining the
  gap between `P` and the total; an `FX` line requires a rate snapshot.
- `OTHER` lines are unmatched by definition and leave the invoice in variance.
- `lines gap = total − Σ lines` must be exactly zero (both sides were typed).
- Status: `MISSING_USAGE` if no provider lines exist for the period; else
  `MISSING_RATE` if a provider currency cannot be converted; else `RECONCILED` when
  usage matches, the lines gap is zero and no line is `UNMATCHED`; otherwise `VARIANCE`.
  The estimate is displayed for information only and never feeds the status.
- The monthly summary marks a provider `MISSING_USAGE`, `MISSING_INVOICE` or
  `INVOICED`, never dropping a missing side.
- Invoices are never edited: a correction is an audited delete followed by a new entry.

## Billing provider (Stripe) reconciliation

`src/modules/integrations/stripe.ts` reads a restricted read-only key.

- Payments are succeeded charges; refunds are positive magnitudes pointing at their
  charge (else payment intent); credit notes are separate documents naming the invoice
  they reduce. Stripe's pinned API version exposes no invoice link on charges/refunds, so
  `invoiceExternalId` stays `null`, never guessed.
- Reconciliation compares the **stored** succeeded payments minus succeeded refunds per
  currency for the creation window with Stripe balance transactions of types
  `charge`/`refund` (refunds negative), signed, same window, tolerance **0.01**;
  `INCOMPLETE` when either side was cut. Fees, payouts, transfers and disputes are
  excluded. Balance transactions use the settlement currency, so a multi-currency
  settlement difference surfaces as `MISMATCH` instead of being hidden.
- Amounts arrive in minor units and are converted exactly with the currency's exponent;
  no currency conversion is performed.
- Imported snapshots are separate from `RevenueDocument`; matching to a project is
  described below.
- **Gap**: the adapter and import functions exist, but no page or scheduled job triggers
  a Stripe import yet; see [Limitations](./limitations.md#micro-business-and-billing).

## CI usage and cost reconciliation (GitHub Actions, GitLab)

- A job's duration is rounded **up to the whole minute**, then multiplied by the
  configured runner `factor` (Linux 1, Windows 2, macOS 10 on GitHub) × the configured
  minute rate. Rates come from `CiMinuteRate` per connection, runner class, kind and
  effective date — never hardcoded; the most recent rate with `effectiveFrom ≤ period
  end` wins.
- A shared-runner rate produces `DERIVED` entries; a self-hosted rate produces
  `ESTIMATED` entries (no invoice exists). Without a matching rate usage is still
  stored, no amount is invented. Unrated jobs are counted/unknown, not zero.
- Derived entries are `DRAFT` and keyed by a deterministic `importKey` (`ci-usage:…`),
  so a re-sync updates the amount instead of duplicating it; finalized entries are never
  overwritten. Only `REPOSITORY` project mappings attribute aggregate use; unmapped use
  stays unallocated and visible.
- Reconciliation compares the provider's reported minutes (paid minutes, plan/namespace
  totals) with derived billable minutes for the same period: states `reconciled`, `gap`,
  `not-authorised` (403/404 stored explicitly, never zero) and `no-derived`. The provider
  total covers the whole organisation/plan while jobs cover the bounded tracked
  selection (at most five completed runs/pipelines per repository/project), so a
  positive gap is expected and reported, never forced to zero; older runs have unknown
  jobs, not jobless runs.

## Engineering cost reconciliation

`buildEngineeringReport` (`src/modules/integrations/engineering.ts`) classifies every
ledger entry of the month once, in priority order:

1. CI/CD — `importKey` starts `ci-usage:` or tag `ci`;
2. AI — known AI `sourceProvider` or tag `ai`;
3. cloud — tag `cloud`;
4. SaaS — tag `saas`;
5. unclassified — the rest.

The categories (including unclassified) sum to the ledger total per currency; the
reconciliation row shows `ok` when the sums are equal and the read was not truncated,
otherwise `partial`. A truncated read makes the state `partial` rather than understating
the total silently.

## Invoice statement and project matching

Revenue documents are reconciled from their rows (`statementOf`,
`src/modules/micro-business/revenue.ts`), never from a stored status:

- `netIssued = invoice amount − credit notes`;
- `paid = payments − refunds`; `writtenOff = Σ write-offs`;
- `outstanding = netIssued − paid − writtenOff`;
- status order: if `outstanding > 0`, `OVERDUE` when the due day is strictly before the
  owner's calendar day (even if partly paid), else `PARTIALLY_PAID` when `paid > 0`,
  else `OPEN`; if `outstanding ≤ 0`: `WRITTEN_OFF` when anything was written off, else
  `PAID` when `paid > 0`, else `CREDITED`;
- `overdueDays` counts whole calendar days from due day to the current day, zero when
  not past due.

Refusals: overpayment, refund above what was received, write-off above the remaining
balance, and a credit note above the outstanding balance or dated before its invoice are
refused with an explicit message. A credit note is never a negative invoice.

Imported Stripe invoices are matched to projects (`billing-matching.ts`):

- **Exact metadata**: an invoice or credit note whose Stripe metadata `project_ref`
  (non-empty trimmed string) equals a project's `billingReference` exactly
  (case-sensitive) is auto-assigned `METADATA_MATCH` (archived projects included). A
  credit note with no own match follows its assigned parent invoice (`PARENT_INVOICE`).
- **Suggestions** for the rest: only archived-excluded, billable projects with at least
  one signal are candidates; scores are capped at 100: client name exact after NFKC/
  trim/whitespace/lowercase normalisation **+50**, project name appearing as a contiguous
  token phrase in an invoice line description **+30**, same currency **+10**, issue day
  (UTC) inside project start/end bounds when set **+10**. Confidence `HIGH` ≥ 70,
  `MEDIUM` ≥ 40, `LOW` otherwise. Ranked by score, then project name, then id.
- Suggestions never auto-commit. Confirm/dismiss require a manager, record an append-only
  decision with its evidence codes, are audited (`billing_match.*`), and dismissed
  candidates are excluded from later suggestions. A metadata change after an automatic
  match is not re-evaluated, and there is no reassignment after a decision yet.

## Profitability and cost-ledger conservation

- Every cost split works in integer cents (`bigint`). Allocations must stay between zero
  and the entry total and carry its sign. The unallocated remainder is derived
  (`entry.amount − Σ allocations`), never stored. `allocated + unallocated = total`
  exactly, including for credits. A finalized entry and its allocations are locked and
  corrected by a new entry.
- Profitability v1 (`rules.ts`) attributes every direct cost once: allocations first,
  leftover to the entry's project; overhead (costs landing on no project) is spread over
  projects with positive recognised revenue in the same currency in proportion to
  revenue, by largest remainder. Conservation per currency:
  `directCost + overheadAllocated + overheadUnallocated = totalCost`; with no
  positive-revenue project, overhead stays unallocated. See
  [Formulas and allocation policies](./formulas.md#project-profitability-v1).

## Exchange-rate snapshots

A snapshot is one pair (`1 base = rate quote`), an exact rate with 10 decimals, its
`rateDate`, `recordedAt` and frozen source reference. A conversion takes the latest
snapshot of the pair dated on or before the amount's day (ties by `recordedAt`, then
identifier), multiplies exactly and rounds half-up to the cent **once**; the original
amount and currency are kept. A day before the first snapshot has no rate and the amount
stays unknown; the reverse pair is recorded explicitly, never inferred. Snapshots are
never edited or deleted, so a new rate never rewrites an earlier conversion.

## Known gaps

- M18-04 (reconciliation and data-quality center) is open: reconciliation views are
  spread across the budget table, `/ai-costs/reconciliation`, the matching page and the
  engineering page; there is no single data-quality dashboard.
- Manual and imported invoices are not deduplicated against each other, nor are
  accepted quotes and invoices; the cash forecast warns when those sources coexist.
- Stripe charges/refunds carry no invoice link in the pinned API version.
- CI reconciliation compares differently scoped totals (plan/namespace vs tracked
  selection) by design; a positive gap is not an error.
- Bank transfers between two linked accounts remain two rows.
