# Quotes: settings, PDF and backup

The micro-business "Quotes" tab edits real French quotes: bulleted lines, quantities,
units, VAT, discounts, a live A4 preview and PDF export. The interface is in French;
this page covers setup and operational limits.

## Local setup

```sh
npm install
npm run db:generate
npx playwright install chromium   # server-side PDF rendering
cp .env.example .env              # set AUTH_SECRET and INTEGRATION_ENCRYPTION_KEY
docker compose up -d --wait db
npm run db:migrate
npm run db:seed
npm run dev
```

HTML→PDF rendering uses Chromium through Playwright. `npm install` alone does not
always download the browser: `npx playwright install chromium` is explicit and
reproducible. To use a system Chromium, set
`PDF_CHROMIUM_EXECUTABLE_PATH` (optional; see `.env.example`).

## Issuer settings

`/micro-business/settings` holds the issuer block printed on every quote (name, legal
form, share capital, SIREN, VAT number, address, email), the logo and the default
legal notices. Each quote copies these values when it is created: changing the settings
never rewrites a quote already issued. The logo is resized by the browser (256 px) and
stored as a data URL; there is no file volume and no storage service. Without a custom
logo, a neutral built-in logo is printed.

## Bank accounts and payment

The same page manages several bank accounts (name, bank, IBAN, BIC): one is offered by
default on a new quote, and each quote picks its account and payment method (bank
transfer, card, cheque, cash, direct debit, other) in the "Quotes" tab. The "Payment"
block prints the method and a snapshot of the chosen account; changing or deleting an
account afterwards does not alter a quote already issued.

The `add_quote_payment_accounts` migration creates a first "Main account" from each
issuer's former single bank block and marks it as default. Older quotes, which have no
account snapshot, keep printing the bank details from their issuer snapshot.

## Numbering

The template accepts the `{PREFIX}`, `{YYYY}`, `{MM}` and `{SEQ:n}` tokens; the counter
can be reset every year. The number is allocated by a single atomic SQL update in the
creation transaction, and the unique index `(workspaceId, number)` is the final
guard-rail. Entering a number by hand remains possible; if it is ahead of the counter,
the editor offers to advance the counter.

## Demo data and confidentiality

The reference quote contains the client's SIREN and VAT number as well as the issuer's
IBAN. It must never enter Git or a Docker image:

- `reference/` is ignored by `.gitignore` and by `.dockerignore`;
- the seed reads `reference/devis.local.json` if present, otherwise it skips quotes;
- `SEED_QUOTE_DEMO=true` seeds a fictitious quote (same 24 bullets, €1,500, VAT
  "None") for CI or a throwaway database. It never overwrites the settings of an
  already registered issuer.

## JSON backup

`/micro-business/settings` offers export and import of a versioned file
(`version: 1`) containing the issuer, clients, quotes and their lines. Import is
additive: clients are matched by name, quotes by number, an existing number is
skipped, nothing is deleted. The issuer settings are the only configuration replaced.
Both operations are audited.

## Known limits

- The PDF opens one Chromium per request: fine for personal use, to revisit if
  rendering becomes a hot path or batch export arrives.
- Chromium runs with `--no-sandbox` in the non-root container. The page only contains
  generated HTML and data URL images (PNG/JPEG/WebP), with no script or network.
- The preview follows typing and reproduces the document; for a very long quote, the
  exact pagination is the PDF's (repeated table header, rows not split), and the
  preview may show a sheet taller than A4.
- Autosave assumes a single editor: two tabs on the same draft overwrite each other in
  save order.

## Verification

```sh
npm run typecheck
npm run lint
npm test
NEXT_OUTPUT=standalone npm run build
```

Then, with a quote created: download the PDF and check two A4 pages, the totals, the
VAT mention, the legal line and `n / N` in the footer; create a multi-page quote and
check that the table header repeats. Access control is covered by the route tests:
missing session → 401, module disabled → 404, role without export permission → 403.
