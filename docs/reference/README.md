# Product reference

Reference pages for the people who operate this dashboard and for the members of a
workspace who need to understand what a figure means, who can read it and how long it
is kept. They describe what the code **actually does today**; a feature that is not
implemented is listed as a limitation, never described as if it existed.

| I need to understand… | Page |
| --- | --- |
| Roles, permissions, record scopes, module guards, plans/entitlements and exports | [Permissions and scopes](./permissions-and-scopes.md) |
| What is stored, what is never stored, how long data lives, backups and deletion | [Retention and privacy](./retention-and-privacy.md) |
| How imports, invoices, CI, billing and ledger figures are reconciled | [Reconciliation](./reconciliation.md) |
| Every indicator, KPI, alert rule and allocation policy, with its formula | [Formulas and allocation policies](./formulas.md) |
| What the product does not do, and the known gaps | [Limitations and non-accounting scope](./limitations.md) |

Architecture and design decisions live in
[`docs/architecture/overview.md`](../architecture/overview.md); operator procedures
(backup/restore, credentials, diagnostics, smoke verification) live in
[`docs/operations/`](../operations/README.md).

## Reading the figures

- **Not official accounting.** The dashboard is a steering companion. It records
  estimates, budgets, forecasts and private management figures; it is not an accounting
  system, does not produce statutory statements and gives no tax advice. See
  [Limitations and non-accounting scope](./limitations.md).
- **Exact decimals.** Amounts are stored as `numeric(18, 2)` and calculated with
  `decimal.js`. When a rounding is unavoidable, it is stated in the formula and applied
  **once**, half-up, at the boundary. Floats are never used for money.
- **One currency at a time.** Currencies are never converted implicitly. Totals are
  per currency; a currency with no data is shown as unknown or absent, not as a zero.
  The only conversion path is an explicit exchange-rate snapshot (`docs/reference/formulas.md#exchange-rate-snapshots`).
- **Unknown is not zero.** A missing rate, a never-recorded balance, an unconnected
  provider and a truncated read each read differently from a real zero. The same rule
  holds for a month with no transaction and for an account with no operation.
- **Dates.** Operation dates are calendar days (`YYYY-MM-DD`, UTC date-only).
  Instants are stored in UTC (`timestamptz`) and displayed in the workspace time zone.
  Monthly windows use an inclusive start and an exclusive end.
- **Fictitious examples only.** Every example in these pages uses invented names,
  amounts and addresses. Never paste a real transaction, bank identifier, token,
  password, address or document into a doc, ticket, screenshot or test.

## Keeping these pages honest

When a formula, permission, retention rule, reconciliation rule or privacy behaviour
changes, update the matching page in this directory in the same change. The relative
links and anchors in `README.md` and `docs/` are checked by
`src/lib/docs-links.test.ts`; formula examples are reproduced against the pure functions
and their unit tests during review.
