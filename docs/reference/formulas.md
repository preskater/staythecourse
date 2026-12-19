# Formulas and allocation policies

Canonical definitions of every published indicator, alert rule and allocation policy.
Each section names the pure functions that implement it; the screens, exports and
profitability service call those functions rather than duplicating arithmetic.

## Conventions

- Amounts are exact decimals (`numeric(18, 2)`), never floats; negative is an outflow
  unless a section says a magnitude is reported positive. Rounding, when required, is
  half-up and applied once at the stated boundary.
- Totals are computed **per currency**; currencies are never implicitly converted.
- "Unknown" (`null`, « — », « inconnu ») is distinct from a real zero, and "no data"
  is distinct from "not connected" and from an error. Missing inputs withhold a figure
  instead of substituting zero.
- Operation dates are calendar days (UTC date-only); monthly windows are start
  inclusive, end exclusive. Instants are UTC.
- Examples are fictitious. Formula samples are reproduced against the pure functions
  and their unit tests in review.
- Indicator definitions below were moved from the architecture overview; the other
  sections complete the catalogue for newer modules. See
  [Limitations](./limitations.md) for what is not implemented.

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
  - *Pull requests ouvertes* — the number of stored `PULL_REQUEST` rows in the issue
    snapshot set, i.e. open at the last synchronisation. Unavailable (not zero) when no
    connection counted as reading issues exists (the issues view is wired to GitHub;
    GitLab merge requests are stored as delivery history instead).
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
    rows because issues are only stored for the bounded selection. GitHub's counter
    includes pull requests and GitLab's `open_issues_count` counts issues only; the
    text says which. A provider without a counter is "not evaluated". DA-02 defines no
    issue backlog figure (only pull request counts), so there was none to reuse.
  - *Jalons en retard* — at least one open milestone past its due date, read exactly as
    `describeMilestoneDue` reads it (a closed or undated milestone is never late). Only
    evaluated for GitHub connections (`MILESTONE_PROVIDERS`), on repositories inside the
    bounded selection computed with the adapter's own `selectRepositoriesToScan` per
    connection; other providers are "not evaluated".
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

An indicator is only displayed once its definition is written down, which is
what this section is for.

## Alert rules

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
- *AI budget threshold / overrun* (`ai-costs/budgets.ts`) — spend of a budget's scope
  (dimension and value, or the whole workspace) in the calendar month: entries whose
  period starts in the month, refunds included, same currency, never converted. A
  budget with no entry in its scope this month stays quiet (missing data is not a zero
  spend). With `percent = spent ÷ cap × 100`: the **threshold** fires when the spend
  has reached the configured share (**default 80 %**) without being exceeded (`spent ≤
  cap`, `percent ≥ threshold` and `percent > 0` — at exactly 100 % it still fires); the
  **overrun** fires when `spent > cap` and the overrun percentage
  `(spent − cap) ÷ cap × 100` reaches the configured margin (default 0 → any overrun).
  The first cent over resolves the threshold episode while the overrun opens. An
  agent's policy percentage overrides the workspace rule for that agent; `null` falls
  back to the workspace rule. There is no per-model budget (the ledger has no model
  column).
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

## Budget recommendations and simulation floors

Budget recommendations (M8-05, `src/modules/budget/recommendations.ts`) are deterministic
and computed from **shared** transactions on **shared** accounts only (categorised,
non-transfer, in the window); if the history read hits its row bound, the section says
it is truncated and no recommendation is computed:

- **window** — the six complete months before the target month (target excluded);
- **sample months** — months of the window where the category/currency has at least one
  row; fewer than **3** samples is "insufficient history" and nothing is proposed;
- **monthly total** — expenses as positive magnitude (a refund reduces its month),
  income as received; transfers and uncategorised rows never count;
- **proposed amount** — the median of the sample months, rounded half-up on cents;
  hidden when ≤ 0, when equal to the current shared envelope, or when a decision
  already exists for the target month and formula version;
- **trend** — with `n` sample months, `earlier` = average of the first `floor(n/2)`
  totals and `recent` = average of the remaining `ceil(n/2)` totals;
  `trendPercent = (recent − earlier) ÷ |earlier| × 100`, rounded half-up to one
  decimal (when `earlier` is zero: 0 % if `recent` is also zero, else 100 %). An
  absolute value strictly below 10 % is `stable`, otherwise `up` or `down`;
- **months above the envelope** — sample months whose total exceeds the current shared
  envelope; evidence only, never part of the proposed amount;
- currencies are never converted; a proposal is per category **and** currency.

Account floor suggestion (`src/modules/budget/account-threshold.ts`), used only by the
read-only expense simulation:

- **suggested floor** = `max(average expenses of the last three complete months
  rounded half-up to cents, current month's still-pending expenses)`; the average
  always divides by 3, empty months included;
- resolution order: the account's own `lowBalanceThreshold` (including an explicit
  zero) → a positive global `LOW_BALANCE` threshold when it is at least the suggestion
  → the suggestion when positive → zero (no floor). The alert engine uses the account
  setting or the global rule only, never the suggestion.

## Loans

`src/modules/loans/schedule.ts` projects one loan's instalments month by month from
the recorded terms; it stores no amortisation schedule (M21-02) and links no account
(M21-03).

- **monthly rate** `i = annualRatePercent ÷ 100 ÷ 12`.
- **constant annuity** (after the deferral):
  `M = P × i ÷ (1 − (1 + i)^(−n))`, where `P = initialPrincipal` and
  `n = termMonths − interestOnlyMonths`; rounded half-up on cents. A zero rate is
  `M = P ÷ n`. Missing rate or term → unknown (`null`), never zero.
- **interest-only deferral** (`index < interestOnlyMonths`):
  `instalment = P × i`, rounded half-up on cents (zero for a zero-rate loan).
- **insurance** (`monthlyInsuranceCost`): `NONE` → explicit 0; `null` mode → unknown;
  `FIXED_MONTHLY` → the recorded monthly amount; `RATE_OF_PRINCIPAL` →
  `P × insuranceRate ÷ 100 ÷ 12`; `RATE_OF_BALANCE` →
  `outstandingBalance × insuranceRate ÷ 100 ÷ 12` (unknown without a balance); rates
  rounded half-up on cents.
- **payment amount** = instalment + insurance; `null` when the instalment is unknown,
  `complete` false when the insurance is unknown (the amount is then partial and the
  row names the missing part).
- **schedule bounds**: no `firstDueDate` → no schedule (listed with its reason); a
  recorded balance of zero stops the series; no payment before the first due month or
  at `index ≥ termMonths`; payment day is `paymentDay` or the first due date's day,
  clamped to the month's last day; `termMonths` includes the deferral months.
- **currency**: one explicit currency per loan; no conversion and no cross-currency
  total.

Example (fictitious): principal 12 000,00 EUR, 2,00 % annual, 60 months, 0 deferral,
no insurance: monthly rate 0,001666…; annuity `M = 12000 × i ÷ (1 − (1 + i)^(−60))`
→ **210,33 EUR** (rounded half-up). With a 0 % rate, `12000 ÷ 60 = 200,00 EUR`.

## Micro-business: revenue, quotes and business expenses

### Invoice statement and monthly revenue

`statementOf` (`src/modules/micro-business/revenue.ts`) derives every figure from the
rows and the owner's current calendar day:

- `credited = Σ credit notes`; `netIssued = amount − credited`;
- `paid = Σ payments − Σ refunds`; `writtenOff = Σ write-offs`;
- `outstanding = netIssued − paid − writtenOff`;
- status order: if `outstanding > 0`, `OVERDUE` when `dueOn < asOf` (strict calendar-day
  comparison, even when partly paid), else `PARTIALLY_PAID` when `paid > 0`, else
  `OPEN`; if `outstanding ≤ 0`, `WRITTEN_OFF` when `writtenOff > 0`, else `PAID` when
  `paid > 0`, else `CREDITED`;
- `overdueDays` = whole calendar days from `dueOn` to `asOf` when the due day is past,
  else 0. The due day itself is never overdue;
- refusals: overpayment, refund above `paid`, write-off above `outstanding`, credit note
  above the remaining balance or dated before its invoice.

The monthly revenue summary (`summariseRevenueMonth`) keeps movements dated inside the
month only, per currency: `issued = invoices − credit notes` (by issue day),
`recognized = frozen recognition amounts`, `paid = payments − refunds`,
`writtenOff = write-offs`. A month with no entry returns no row, not a row of zeros.

### Quote totals

`computeLineCents` / `computeQuoteTotals` (`src/modules/micro-business/quotes.ts`)
work in integer cents, rounding once per line step (half-up):

- `gross = round(quantity × unitPriceHT × 100)` cents;
- `discount` = `round(gross × percent ÷ 100)` for `PERCENT`, or
  `round(discountValue × 100)` for `AMOUNT`, `NONE` = 0, clamped to `[0, gross]`;
- `totalHT = gross − discount`;
- `vat = round(totalHT × vatRate ÷ 100)` cents;
- `totalTTC = totalHT + vat`;
- quote totals sum the lines' cents; `totalHT`, `totalVAT` and `totalTTC` are the sums,
  and VAT detail is grouped by rate, sorted ascending.

Example (fictitious): 2 × 100,00 EUR HT, 10 % discount, 20 % VAT → gross 20 000 c,
discount 2 000 c, HT 18 000 c = 180,00 EUR, VAT 3 600 c = 36,00 EUR, TTC 216,00 EUR.

### Business expenses and obligations

Recurring business expenses (`src/modules/micro-business/expenses.ts`) reuse the
budget recurrence calendar (`occurrenceDatesForMonth`): day = start date's day of month
clamped to the month's length (31 → 28/29 February, 30 April); cadence `MONTHLY`,
`QUARTERLY` (every third month from the start month) or `YEARLY` (start month);
end date inclusive. Upcoming occurrences are computed on read from `fromDate` through
the window (occurrences before `fromDate` dropped), one date per definition per month,
sorted by date/label/id. Nothing is materialised; every amount is a planning estimate
for `EXPENSE`, `OBLIGATION` or `RESERVE`, never a payment or tax advice.

## Cash forecast (M16-04)

`computeCashForecast` (`src/modules/micro-business/cash-forecast.ts`), pure, per
currency, never converted, as of a calendar day `asOf`:

- **horizon** — 90 days in three non-overlapping 30-day buckets counted from `asOf`:
  `D0_29` (offsets 0..29), `D30_59` (30..59), `D60_89` (60..89). An expected day at
  offset ≥ 90 is outside the horizon and reported separately (`beyondHorizon`), never
  dropped; a day before `asOf` is clamped to the first bucket.
- **constated inflows** (`CONSTATED`) — outstanding amounts of manual invoices and
  imported `OPEN` invoices, per currency, due day = `dueOn` (imported due instants
  become calendar days in the workspace time zone). An invoice without a due date is
  listed in `unplaced`, never dropped. An outstanding invoice past due is flagged
  `late` (`dueDay < asOf`).
- **estimated inflows** (`ESTIMATED`) — accepted quotes TTC, expected at
  `issueDay + signedTermDays` (default **30** days); a past expected day is clamped to
  `asOf` and flagged `late`. Included in `BEST` and `BASE`, excluded from `WORST`.
- **estimated outflows** (`ESTIMATED`) — occurrences of `BusinessExpense` (expense,
  obligation, reserve) from `asOf` by the recurrence calendar above.
- **scenarios** — `BEST`: invoices collected at their due day (delay 0), accepted
  quotes included; `BASE`: invoices shifted by `baseDelayDays` (default **30**),
  accepted quotes included; `WORST`: invoices shifted by `worstDelayDays` (default
  **60**), accepted quotes excluded. `worstDelayDays` is never lower than
  `baseDelayDays`: a URL `worst` below a URL `base` is ignored with a notice, and the
  resolver clamps any other lower value to the effective base delay.
- **assumptions** (`resolveForecastAssumptions`): URL overrides `term`, `base`,
  `worst` (0..365 days; malformed or inverted values ignored with a notice, never
  persisted).
  Otherwise delays come from **fully paid manual invoices** with a due date, no
  write-off, positive net issued and payments ≥ net issued: delay =
  `max(0, last payment day − due day)`. With at least **3** samples, `baseDelayDays` =
  rounded half-up mean delay and `worstDelayDays` = maximum delay; fewer than 3
  samples falls back to the labelled 30/30/60-day defaults.
- **totals** — per bucket and scenario: `constatedInflow`, `estimatedInflow`,
  `estimatedOutflow`, and `net = constatedInflow + estimatedInflow − estimatedOutflow`.
  Bucket totals sum into the scenario total in the same way; `beyondHorizon` keeps its
  own count and amounts.
- **warnings/flags**: `manualReceivables`, `importedReceivables`, `signedQuotes`
  recorded; the page warns when manual and imported invoices coexist or accepted
  quotes may already be invoiced. No bank balance is read; a currency with no input is
  not invented.

Example (fictitious, `asOf = 2026-12-20`): a 2 000,00 EUR manual invoice due
2026-12-31, base delay 30, worst delay 60, and a recurring 100,00 EUR monthly expense
starting 2026-12-01 (next occurrences Jan 1, Feb 1 and Mar 1, 2027). The invoice lands
in `D0_29` in `BEST`, `D30_59` in `BASE` (expected Jan 19) and `D60_89` in `WORST`
(expected Feb 18); the expenses are −100,00 in each bucket. So `BEST` bucket nets are
1 900,00 / −100,00 / −100,00, `BASE` −100,00 / 1 900,00 / −100,00, and `WORST` −100,00
/ −100,00 / 1 900,00. Scenario totals are 2 000,00 constated inflow, 300,00 estimated
outflow and net 1 700,00 in every scenario.

## Cost ledger and rounding

`src/modules/ai-costs/{money,amount,actuality,source,ledger,exchange}.ts`:

- A cost entry is a signed exact amount in one currency over an inclusive
  `periodStart`..`periodEnd` (negative = credit or refund), with a mandatory
  **actuality** (`observed`, `derived`, `allocated`, `estimated`, `reconciled`), a
  frozen source reference (provider / import / manual, identifiers only; token-shaped
  values are refused) and optional dimensions/tags.
- Provider exports may carry more than two decimals; they are rounded **half-up to the
  cent exactly once** at the boundary (`roundToCents`) and the original currency is
  kept. A conversion multiplies by an exchange-rate snapshot and rounds half-up to the
  cent once (`costMoney`); `toCents` for splitting rejects more than two decimals
  rather than losing a fraction silently.
- An unknown amount (`money: null`) makes any total containing it `null`, never a
  partial sum or zero; an empty set is unknown too.
- `summarizeAllocation` derives `unallocated = total − allocated` in cents; the
  unallocated remainder is never stored. A draft entry is editable; a finalized entry
  and its allocations are locked and corrected by a new entry.
- Overviews and engineering reports count an entry in the month of its `periodStart`,
  even when its period runs past the month; one entry counts once.

## Allocation policies

### Exact split arithmetic (`src/modules/ai-costs/allocation.ts`)

`allocateCents(totalCents, weights)` works on integer cents (`bigint`), never floats:

1. take the absolute total and positive weights; each part gets `floor(exact share)`;
2. distribute the leftover cents one by one to the parts with the largest fractional
   remainders, ties to the earliest part;
3. apply the total's sign after splitting, so a credit is split the same way.

`splitEvenly(totalCents, parts)` gives every part an equal share and the leftover cents
to the earliest parts. The shares always sum to the total exactly, for positive and
negative totals.

Allocations on an entry must stay between zero and the entry total and carry its sign
(a positive allocation on a credit is refused even if another row cancels it); the
sum of allocations may not exceed the total. `allocated + unallocated = total` in
cents is checked on every write. A target with a zero share produces no allocation
row.

### Policy kinds (`src/modules/ai-costs/policy.ts`)

A policy is a named, immutable list of **versions**; each version snapshots its
targets (dimension sets), so a past split stays explainable. A target needs at least
one dimension; duplicate dimension sets are refused; at most 100 targets; policies are
archived, never deleted.

| Kind | Weight read for each target | Specific rules |
| --- | --- | --- |
| `MANUAL` | the signed amount itself (two decimals, entry's sign) | the amounts may sum to less than the total; the remainder stays unallocated. Sign checks apply. |
| `EQUAL_SEAT` | whole number of seats | every seat costs the same; split proportional to seats. A subscription with this policy gives each target weight 1 (even split). |
| `USAGE_WEIGHTED` | non-negative usage figure (tokens, minutes…) up to 6 decimals | zero weight on every target is refused. |
| `REVENUE_WEIGHTED` | target project's **net invoiced revenue** over the entry's inclusive period in the entry's currency: invoices − credit notes issued between `periodStart` and `periodEnd`; payments ignored | every target must carry a `projectId`; a document in another currency is refused, never converted; a negative net is refused by the split. |
| `FIXED_PERCENTAGE` | percentage stored on the version (2 decimals, total ≤ 100) | takes no measure; the share below 100 % stays unallocated by giving a trailing residual slot the remaining basis points in the same largest-remainder split. |

- `planPolicyAllocations` splits the entry's unallocated remainder across the version's
  targets; all-zero weights are refused rather than guessed. Archiving a policy hides
  it from new applications while its versions keep explaining past allocations.
- **Subscriptions** accept only `EQUAL_SEAT`, `FIXED_PERCENTAGE` and
  `REVENUE_WEIGHTED` (the kinds needing no typed measure per renewal); `MANUAL` and
  `USAGE_WEIGHTED` are refused when saving a subscription. Each due renewal is booked
  once as a `DERIVED` entry tagged `subscription` and split by that policy.
- **AI cost explorer**: filters apply to the entry's own dimensions, not to allocation
  shares; its unfiltered total over the cycle equals the overview's.
- **CI and time attribution**: aggregate CI usage and `TimeEntry` rows attach to a
  project only through a `REPOSITORY` project mapping (`ProjectMapping`); unmapped use
  stays unallocated and visible. A time person links only through an explicit
  `TimePersonMapping`, never by name or e-mail inference.
- **Repository → project mapping** (`src/modules/micro-business/mapping.ts`): most
  specific selector first — folder → branch → label → milestone → repository; longest
  folder wins. Two projects at the deciding level are "ambiguous" and go to the review
  queue like unmapped activity; nothing is attributed by guess.
- **Bank account mapping** (`src/modules/bank`): explicit one-to-one mapping, external
  and internal currency must match, no conversion; unmapping deletes the link only and
  keeps imported transactions.
- **Profitability** follows the attribution rules below; **Stripe invoice-to-project**
  matching is described in [Reconciliation](./reconciliation.md#invoice-statement-and-project-matching).

## Project profitability v1

`calculateProfitability` (`src/modules/profitability/rules.ts`, rules `v1`), pure and
deterministic, per currency, never converted, over an inclusive day range:

- **recognised revenue** — an invoice counts on its issue day for its amount, unless it
  carries a recognition snapshot (`recognizedOn` + `recognizedAmount`), which then
  counts instead (its day, its amount). A credit note subtracts its amount on its own
  issue day. Payments, refunds and write-offs are cash events and never change
  recognised revenue.
- **direct cost** — cost entries whose `periodStart` is in the range. An entry with
  allocations counts through them, each on its own project; the unallocated remainder
  goes to the entry's own project (`projectId`). Each cent lands once.
- **overhead** — whatever lands on no project. It is spread over the projects with
  positive recognised revenue in that currency, in proportion to that revenue, using
  `allocateCents` (largest remainder, whole cents). If no project has positive revenue
  in the currency, overhead stays unallocated.
- **contribution margin** = recognised revenue − direct cost;
  **project result** = contribution margin − allocated overhead.
- **conservation** per currency: `directCost + overheadAllocated + overheadUnallocated
  = totalCost` (every cost of the range).
- Every result carries `ruleVersion`; an unknown version is refused. A rule change is a
  new version, never an edit. `getProjectProfitability` (`service.ts`) is the single
  entry point and requires `read-internal-rates` (owner only); every other role,
  including `ADMIN`, receives `ProfitabilityForbiddenError`. There is no page yet
  (M15-03).

Example (fictitious): Alpha revenue 5 000,00 and direct cost 691,50; Beta revenue
1 000,00 and direct cost 30,00; overhead 60,00 EUR, no allocations to non-project.
Alpha margin 4 308,50, Beta margin 970,00. Overhead shares by revenue (5:1):
Alpha 50,00 and Beta 10,00. Project results: Alpha 4 258,50, Beta 960,00. Totals:
revenue 6 000,00, direct cost 721,50, allocated overhead 60,00, unallocated overhead
0,00, total cost 781,50.

## Exchange rate snapshots

`src/modules/ai-costs/exchange.ts`:

- a snapshot is one pair (`1 baseCurrency = rate quoteCurrency`), an exact rate with 10
  decimals, a `rateDate` (calendar day it is in force from), a `recordedAt` instant and
  a frozen source reference. Snapshots are never edited or deleted;
- a lookup takes the latest snapshot of the pair dated on or before the amount's day,
  ties broken by `recordedAt` then identifier; a day before the first snapshot has no
  rate and the amount stays unknown. The reverse pair is recorded explicitly, never
  derived from an inverse;
- conversion multiplies the exact amount and rounds **half-up to the cent once**; the
  original amount and currency stay beside the converted figure and a converted amount
  references the snapshot it used, so recording a newer rate never rewrites an earlier
  conversion. There is no live rate feed and no implicit rate.

Example (fictitious): 100,00 EUR provider lines converted with a snapshot
`1 EUR = 1,0875 USD` give 108,75 USD (the rate itself is not rounded on entry).

## AI costs

### Overview KPIs (`src/modules/ai-costs/overview.ts`)

The billing cycle is the calendar month containing today (the owner's time zone).
Every KPI carries its formula, period, sources and a state (`ok`, `no-data`,
`insufficient`, `not-connected`, `error`); a missing figure is never zero.

- **Spend of the cycle** — sum of entries whose `periodStart` is in the month, per
  currency, refunds included (negative amounts reduce it); grouped by actuality for
  the detail table. Entries whose period extends into the next cycle still count in
  the start month and are noted. No entry → `no-data`; ledger read failure → `error`.
- **Cycle progress** — `elapsed = today − cycle.start` in days + 1; `total =` days in
  the month; `percent = floor(elapsed × 100 ÷ total)`; detail "Jour elapsed sur total".
- **Spend vs budget** — for every workspace-wide budget (`dimension = workspace`),
  spend of the month in the budget's currency; `percent = spent ÷ cap × 100`
  (display one decimal, half-up). No workspace budget or no spend in its currency →
  `no-data`; a currency without spending reads "— de cap", never 0 %.
- **Billing-cycle forecast** — formula and minimum-sample rule below, always labelled
  estimated; if every currency lacks enough data → `insufficient`.
- **Requests / token classes / cache rate** — not connected yet (no usage source feeds
  the overview): definition strings only. The cache-rate definition is
  `cached reads ÷ (input + cached reads)`.

### Billing-cycle forecast (M12-04, `src/modules/ai-costs/forecast.ts`)

Per currency, never converted, always `ESTIMATED`:

`forecast = metered to date + daily rate × remaining days + subscriptions booked this
cycle + renewals scheduled after today through the cycle end`

- **metered usage** — ledger entries without the `subscription` tag, by the day their
  `periodStart` falls; `meteredToDate` sums them from cycle start through today.
- **daily rate** — sum of metered amounts in the last `WINDOW_DAYS` (**14**) days
  ending today (today included, possibly reaching into the previous cycle) ÷ 14.
  `daysWithData` counts distinct days with non-zero metered spend in that window.
- **remaining days** — `round((cycle.end − today) ÷ 1 day) − 1` (0 on the last day).
- **sufficient data** — `daysWithData ≥ MIN_DAYS_WITH_DATA` (**5**) or `remaining = 0`.
  Otherwise `dailyRate`, `meteredForecast` and `total` are `null` ("données
  insuffisantes"), never a confident-looking guess. On the last day the known spend
  stands.
- **subscriptions** — renewals already booked this cycle (tagged entries) plus
  renewals the register schedules after today and no later than the cycle's last day
  (`seats × seatPrice`, cancellation respected); a renewal on the last day belongs to
  this cycle. The forecast card lists every assumption/renewal.

### Subscriptions (M12-05, `src/modules/ai-costs/subscriptions.ts`)

- `periodCost = seats × seatPrice` per renewal; renewal dates follow the recurring
  calendar (day of month clamped, monthly/quarterly/yearly counted from the start
  month). `dueRenewals` walks from the start (or a bounded window) through today,
  before `cancelledOn`, at most **36** renewals per pass; a renewal pays from its date
  to the day before the next one.
- Each due renewal is booked once (`AiSubscriptionRenewal` unique per date) as a
  `DERIVED` `CostEntry` tagged `subscription` covering the paid period, then split by
  the subscription's allocation policy (only `EQUAL_SEAT`, `FIXED_PERCENTAGE` and
  `REVENUE_WEIGHTED`). Booking is idempotent and runs when the page renders and after
  a save. Cancelling stamps `cancelledOn` (first unbilled day) and keeps booked
  renewals; a subscription is not edited (cancel and declare a new one).
- Core formula per currency: **AI cost = metered usage (entries without the tag) +
  subscriptions (tagged entries)**. `allowanceUsage(allowance, metered)`:
  `no-allowance` when no allowance is set; `no-data` when no metered entry of that
  provider exists in the period; `overage` when `metered > allowance` (overage =
  difference); `within` otherwise (remaining = allowance − metered). Overage is never
  claimed on missing metered data.

### AI budgets (`src/modules/ai-costs/budgets.ts`)

- A budget caps one dimension of the ledger in one currency: `workspace`, `provider`,
  `project`, `client`, `developer` or `agent`; at most 100 per workspace; amount
  strictly positive, two decimals; no conversion or cross-currency comparison.
- **Spend** — entries whose `periodStart` is in the calendar month, matching the
  dimension value, refunds included; `entryCount = 0` means "no data", stays quiet
  (no alert, row state `no-data`).
- **Percent** — `spent ÷ cap × 100`, displayed one decimal half-up (comma in French).
  Row state: `overrun` when `spent > cap`; else `threshold` when
  `percent ≥ thresholdPercent` and `percent > 0`; else `ok`.
- Alert thresholds and agent overrides are in [Alert rules](#alert-rules). No
  per-model budget (the ledger has no model column), no spend cut-off.

### Multidimensional explorer (`src/modules/ai-costs/explorer.ts`)

Filters live in the URL and combine with AND over the entry's own dimensions
(`provider`, `project`, `client`, `developer`, `repository`, `agent`, `environment`),
plus an inclusive period on `periodStart` (default: current cycle; invalid date falls
back, inverted range swapped). A value absent from the workspace's ledger options is
ignored, never turned into a filter matching nothing; `none` selects entries where the
dimension is unset. Groups by one dimension; pages source entries 50 per page. Because
it filters the same rows the overview sums, its unfiltered cycle total equals the
overview's. Allocations are not used to attribute shares here.

## Engineering, CI and time

### Engineering cost dashboard (M14-07, `src/modules/integrations/engineering.ts`)

One calendar month, per currency, never converted; every metric has a state and the
page repeats the formulas (`ENGINEERING_FORMULAS`). Entries count by `periodStart`.

- **Ledger classification** — each entry in exactly one category, priority:
  CI/CD (`importKey` starts `ci-usage:` or tag `ci`) → AI (known AI provider or tag
  `ai`) → cloud (tag `cloud`) → SaaS (tag `saas`) → unclassified. Category totals
  reconcile with the ledger total per currency; a truncated read makes the
  reconciliation `partial`.
- **Labour** — `minutes of TimeEntry in the month ÷ 60 × InternalCostRate of that
  month` (`year`/`month` exact row), per currency of the rate; minutes without a rate
  stay in `unratedMinutes` and the amount is unknown. Without `read-internal-rates`
  the query is never made and the state is hidden ("masqué").
- **Failed/rerun waste** — union of jobs failed or cancelled and jobs with
  `runAttempt > 1` (counted once): `billable minutes × runner factor × rate`; job
  minutes = `ceil((completedAt − startedAt) seconds ÷ 60)`, only when both timestamps
  exist and positive. Rate lookup: matching connection (or global), runner class,
  runner kind, `effectiveFrom ≤ month end`, latest effective date. No rate or no
  duration → job counted in `wasteUnknownRateJobs`, amount unknown.
- **Rework** — distinct `(kind, url)` signals of `DEFECT`, `REVERT`, `ROLLBACK` created
  in the month; cost of each linked run once, per currency. Requires the `agents`
  module active; otherwise absent.
- **Cost per accepted task** — runs with `outcome = ACCEPTED` created in the month:
  linked cost of accepted runs per currency ÷ total accepted-run count; shown per
  currency, `perAccepted = currency total ÷ accepted-run count`.
- **Cost per deployment** — CI/CD ledger cost of the month (positive currency totals
  only) ÷ deployments deployed in the month, per currency; `perDeployment = CI cost ÷
  deployment count`.
- No per-developer ranking or productivity score exists. Month selector defaults to
  the current UTC month. Bounds: 10 000 ledger rows, 5 000 CI jobs, 1 000 agent
  rows; any bound hit sets `truncated`.

### CI derived costs (`src/modules/integrations/actions-costs.ts`)

- Job duration rounded **up to the minute** × configured runner `factor` (Linux 1,
  Windows 2, macOS 10 on GitHub; configured on `CiMinuteRate` for GitLab) × configured
  `amountPerMinute` (rate per connection, runner class, kind, effective date; the most
  recent rate with `effectiveFrom ≤ period end` wins).
- Shared-runner rate → `DERIVED` entries; self-hosted rate → `ESTIMATED` entries
  (no invoice exists). No matching rate → usage stored, no amount invented. Unrated
  jobs remain visible as unknown.
- Only `REPOSITORY` project mappings attribute aggregate usage; unmapped usage stays
  unallocated and visible. Derived entries are `DRAFT`, keyed by deterministic
  `importKey` (`ci-usage:…`), so a re-sync updates instead of duplicating; finalized
  entries are never overwritten.
- Reconciliation compares provider-reported minutes (paid minutes, plan/namespace
  totals; `NOT_AUTHORISED` stored explicitly, never zero) with derived billable
  minutes: states `reconciled`, `gap`, `not-authorised`, `no-derived`. The provider
  total covers the whole plan/organisation while jobs cover the bounded tracked
  selection (at most five completed runs/pipelines per repository/project), so a
  positive gap is expected and reported, never forced to zero; older runs have unknown
  jobs, not jobless runs.

### Time entries (M14-06)

- `TimeEntry` is the canonical provider-neutral record: connection, provider, source
  id, repository, optional merge-request number, provider person id, optional workspace
  member id, optional project id, spent day and `durationMinutes`.
- Durations are whole minutes, rounded up from source seconds; zero-second timelogs
  are skipped. GitLab timelogs map from raw `TimeEntrySnapshot` rows stored by
  M14-03, never re-fetched; re-ingestion upserts by `(connection, external id)`.
- Person linking only through explicit `TimePersonMapping` (no name/e-mail
  inference); project attribution only through `REPOSITORY` mappings, never branch/
  label/milestone from a timelog. Unmapped time stays unallocated and visible.
- Person-level reads require the owner-only `read-internal-rates` permission;
  mapping writes/deletes are audited.

## Agents

`buildAgentPerformance` (`src/modules/agents/metrics.ts`) groups runs by **agent
version × task class**; `UNKNOWN` is its own visible class. At most 10 000 runs per
report, newest ingestion first; a truncated read is stated. `initiator` is never
grouped or ranked.

Run-level definitions:

- **Success rate** — `runs with result = SUCCEEDED ÷ runs with a known result`;
- **Acceptance rate** — `runs with outcome = ACCEPTED ÷ runs with outcome ≠ UNKNOWN`
  (`PARTIAL` is not accepted);
- **Cost per success** — per currency, the median of each successful run's summed
  linked `CostEntry` amounts. A success with no cost in that currency is unknown and
  excluded, never counted as zero; currencies are never mixed;
- **Duration** — median of seconds between `startedAt` and `endedAt` where both are
  known;
- **Retries** — median of known `retries` values;
- **Median** — middle value, or the average of the two middle values;
- **Minimum sample** — `MIN_METRIC_SAMPLE = 5` known values for a rate or median;
  fewer is `insufficient` (value withheld), zero is `no-data`;
- **Unknown counts** — runs missing result, outcome, cost, duration or retries are
  counted apart and displayed.

Pull-request metrics are reported once per linked pull request (never per run, because
one PR can link to several runs/groups):

- **Review cycles** — number of reviews with state `CHANGES_REQUESTED`; unknown
  (`insufficient`) when the stored review list is shorter than the provider's
  `reviewsCount` (truncated);
- **Rework commits** — commits with `committedAt > firstReviewAt`; `no-data` when no
  review was read; `insufficient` when reviews or commits are truncated;
- **Defects** — distinct `DEFECT` signal URLs linked to the runs; defects with no
  linked pull request are counted separately (`unattachedDefects`);
- All links are **associations**, never causality; nothing is attributed to one agent
  when several are linked.

Agent policies (`src/modules/agents/policy.ts`): a policy stores an allowed-model list
and optional per-agent alert percentages (0–1000 %, 2 decimals; `null` falls back to
the workspace rule); its spend ceiling is an `AiBudget` row with `dimension = "agent"`
and value `agentId` (one per currency). A policy override (`CEILING` or `MODEL`)
records an actor, reason and optional day range, is audited, but never silences an
alert and is not enforced by any gateway. Policies are mutable and audited, not
versioned; there is no policy management UI.

## Integrations: CI status, delivery and usage

- **CI status (DA-03)** — for each tracked repository the latest run of each workflow,
  newest started first (ties: repository, workflow). Outcomes: failure
  (`failure`, `timed_out`, `startup_failure`), in progress (status other than
  `completed`), success (`success`), other (completed but neither success nor
  failure). Duration of a completed run = `runUpdatedAt − startedAt` (wall-clock
  including queueing, not billed time); `startedAt` is `run_started_at` (latest
  attempt) or `created_at`. A per-repository CI read failure is stored as a safe code
  and never fails the run; an exhausted quota stops the run. Three states stay
  distinct: unavailable, empty page, not read outside the bounded selection.
- **GitHub delivery (M14-02)** — per repository/run: the 50 most recently updated pull
  requests updated in the last **90 days**, with at most 100 files (path and line
  counts), 30 reviews (author, verdict, instant), 50 commits (SHA, author login,
  instant) and 10 closing issue references; the 20 most recent releases and
  deployments created in the window. Comments are counted, never read. A cut child
  list sets `childrenTruncated`; provider counters stay exact. Retained 395 days.
- **GitLab delivery (M14-03)** — merge requests, pipelines, deployments, issues,
  milestones and timelogs; additions/deletions/changed files stay `null` (no diff
  endpoint); approvals map to `APPROVED` reviews; commits keep SHA and date only;
  timelog summary text is never stored. A refused repository makes the run partial; a
  quota or revoked token stops it.
- **GitHub Actions usage (M14-04)** — optional organisation billing totals are
  `OBSERVED`, never zero when refused (`NOT_AUTHORISED`); enhanced per-repository
  usage when available, otherwise derived from jobs (duration rounded up to the
  minute × OS factor). Costs use `CiMinuteRate`, never hardcoded prices; the derived
  cost formula is in the CI section above.
- **GitLab compute usage (M14-05)** — bounded pipeline jobs plus optional namespace
  quota (`NOT_AUTHORISED` when refused); shared/self-hosted runner kinds drive
  `DERIVED`/`ESTIMATED` actuality; same reconciliation gap logic as GitHub.
- **Conditional requests (DA-04)** — GitHub issue/milestone requests carry stored
  `ETag`/`Last-Modified` validators; a `304` leaves rows untouched and records the
  check; validators expire after 7 days without a write, are dropped on token change
  or untracked repository, and are never sent when malformed. Key includes cache
  version + exact request URL. Not used for projects or GitLab.
- **Agent run links (M13-04)** — `AgentRunPullRequest` links a run to a stored pull
  request by URL (association only); `AgentRunSignal` records URL-only revert/defect/
  rollback signals. Pull-request links cascade when delivery retention prunes the pull
  request; raw URLs remain in `AgentRun.deliveryLinks`.

## Situation summary

`/api/export/summary` composes the same pure functions as the screens
(`readSituationSummary` in `src/modules/dashboard/summary.ts`, pure rendering in
`summary-markdown.ts`) and adds **no new arithmetic**. It is read-only: it never
materialises recurring occurrences (planned dates are recomputed from the series and
matched with stored decisions; a date without a row is `PENDING`) and reuses
`summariseForecastMonth`, `buildBudgetReport`, `computeGoalProgress`,
`buildSavingsThresholds`, `buildSimulatedBalances`, `statementOf`.

- Parameters: `scope=all|finance` (default `all`; `finance` restricts to the budget
  module and its alerts, stating exclusions), `month=YYYY-MM` (malformed falls back to
  the current month), `horizon=1..12` (default 6). Unknown scope or out-of-range
  horizon answers `400` before any read.
- Sections: accounts and recorded balances, reference month actuals and budget
  tracking, recurring series, the month's forecast with undecided movements, salary
  per month (simulated and booked), projected end-of-month balance per account over the
  horizon, savings cushion, goals, properties, loans, unsettled property due dates,
  micro-business projects and outstanding invoices, integration state and active
  alerts. An inactive module's section is reported as unavailable with the reason,
  never as an empty one.
- Bounds: 200 rows per list (`SUMMARY_TABLE_LIMIT`), the month's transactions at the
  10 000 export bound; a cut is reported inside the document ("Lecture tronquée") and
  through `X-Export-Truncated`. Owner text is escaped (`escapeMarkdownCell`); each
  delivery writes one `export.summary` audit entry before the response.

## Source map

| Area | Pure functions / source |
| --- | --- |
| Budget totals, reports, comparison, averages, savings, goals, projection, salary, recurrence, evolution, alerts | `src/modules/budget/*.ts` |
| Budget recommendations | `src/modules/budget/recommendations.ts`, `account-threshold.ts` |
| Loans schedule | `src/modules/loans/schedule.ts`, `src/lib/amortisation.ts` |
| Real estate totals, valuation, KPIs, alerts | `src/modules/real-estate/{domain,valuation,kpis,alerts}.ts` |
| Micro-business revenue, quotes, expenses, cash forecast, matching, alerts | `src/modules/micro-business/{revenue,quotes,expenses,cash-forecast,billing-matching,alerts}.ts` |
| Profitability v1 | `src/modules/profitability/{rules,service}.ts` |
| Cost ledger, exchange, policies, allocation | `src/modules/ai-costs/{money,amount,ledger,exchange,policy,allocation,overview,forecast,subscriptions,budgets,explorer}.ts` |
| Engineering, CI cost, time, integrations | `src/modules/integrations/{engineering,actions-costs,engineering.repository,time.repository}.ts` |
| Agents metrics and policies | `src/modules/agents/{metrics,policy}.ts` |
| Integration indicators (issues, queue, activity, health, CI, delivery) | `src/modules/integrations/{issues,work-queue,metrics,health,ci,github-delivery}.ts` |
| Alerts lifecycle/fingerprints | `src/modules/alerts/{domain,lifecycle,refresh}.ts` |
| Situation summary | `src/modules/dashboard/{summary,summary-markdown}.ts` |
| Exports | `src/lib/exports.ts`, `src/modules/dashboard/summary-markdown.ts` |
