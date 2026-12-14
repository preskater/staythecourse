import Decimal from "decimal.js";
import { ProviderError, requestJson } from "./adapter";
import {
  BILLING_INVOICE_STATUSES,
  BILLING_PAYMENT_STATUSES,
  classifyBillingResponse,
  collectBillingPages,
  type BillingCustomer,
  type BillingInvoice,
  type BillingInvoiceLine,
  type BillingPageOutcome,
  type BillingPageRequest,
  type BillingPayment,
  type BillingProviderAdapter,
  type BillingRefund,
  type BillingRequest,
  type BillingSource,
} from "./billing-adapter";
import {
  assertBillingCustomer,
  assertBillingInvoice,
  assertBillingPayment,
  assertBillingRefund,
} from "./billing-adapter.utils";

/**
 * Stripe read-only billing adapter (M16-02), pinned to Stripe API version
 * `2026-11-18.endive`.
 *
 * Read with a **restricted key** (read-only permissions; see `STRIPE_REQUIRED_SCOPES`).
 * The credential travels in the `Authorization` header only, is never echoed in an error,
 * record or cursor, and Stripe does not report a restricted key's granted permissions:
 * `grantedScopes` is always `null` (unknown, not "none").
 *
 * Mapping to the billing contract and the revenue model (M10-02):
 * - customers: id, optional name, creation instant. No e-mail, address, phone or payment
 *   method is read into a record, even though Stripe returns them in the payload.
 * - invoices (`/v1/invoices`) and credit notes (`/v1/credit_notes`) are both returned by
 *   `listInvoices`: a credit note is a `CREDIT_NOTE` naming the invoice it reduces
 *   (`invoice`), never a negative invoice. Stripe's credit-note statuses map explicitly:
 *   `issued` → `PAID` (the credit is applied), `void` → `VOID`. A credit note carries its
 *   credit amount in `total`, zero in `amountPaid`/`amountDue`, and no due date.
 * - payments are Stripe **charges** (`/v1/charges`): amount, currency, status
 *   (`succeeded`/`pending`/`failed`), creation instant. Stripe's charge and refund
 *   objects carry no invoice link in this API version: the link lives on invoice
 *   payments, and one payment can settle several invoices, so `invoiceId` stays `null`
 *   rather than being guessed.
 * - refunds (`/v1/refunds`) are positive magnitudes pointing at their payment
 *   (`charge`, else `payment_intent`). A credit note and a refund for the same invoice
 *   are both kept: the credit reduces issued revenue, the refund reduces net received
 *   cash. `invoiceId` stays `null` for the same reason as payments.
 * - amounts arrive as integer minor units. They are converted with the currency's
 *   decimal exponent (zero-decimal, three-decimal and two-decimal Stripe currencies) as
 *   exact decimal strings; currencies are preserved, never converted.
 * - invoice metadata is returned as a plain string map for project matching (M16-03).
 *   Metadata is server-side only.
 * - `source.url` is a Stripe dashboard link (test-mode aware); no hosted invoice or PDF
 *   URL (which carries a public token) is stored.
 *
 * Reconciliation: Stripe has no dashboard-totals API. `listStripeWindowTotals` reads
 * `/v1/balance_transactions` for the window and sums the `charge` and `refund` types
 * per currency, signed (refunds are negative), as the provider side of the cash
 * reconciliation. Other balance-transaction types (fees, payouts, transfers, disputes)
 * are excluded, and balance transactions use the account's settlement currency: a
 * multi-currency settlement difference surfaces as a mismatch instead of being hidden.
 */

export const STRIPE_PUBLIC_BASE = "https://api.stripe.com/v1";
export const STRIPE_API_VERSION = "2026-11-18.endive";
export const STRIPE_DASHBOARD_BASE = "https://dashboard.stripe.com";

/** Read permissions of the restricted key; never a write permission. */
export const STRIPE_REQUIRED_SCOPES = [
  "customers:read",
  "invoices:read",
  "credit_notes:read",
  "charges:read",
  "refunds:read",
  "balance_transactions:read",
] as const;

const STRIPE_PAGE_LIMIT = 100;
const MAX_LINE_PAGES = 100;

/** ISO 4217 currencies whose minor unit is not two decimals (Stripe supported list). */
const ZERO_DECIMAL = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA",
  "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
]);
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);

type Raw = Record<string, unknown>;

const invalid = (what: string) => new ProviderError("INVALID_RESPONSE", `Réponse Stripe inattendue : ${what}.`);

export function resolveStripeBaseUrl(instanceUrl: string): string {
  const trimmed = instanceUrl.trim().replace(/\/+$/, "");
  if (trimmed === "") return STRIPE_PUBLIC_BASE;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalid("URL d'instance");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw invalid("URL d'instance");
  }
  // The key travels in a header: never let a URL carry its own credentials.
  if (parsed.username || parsed.password) throw invalid("URL d'instance");
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function get<T>(request: BillingRequest, path: string, query?: URLSearchParams): Promise<T> {
  const base = resolveStripeBaseUrl(request.instanceUrl);
  const search = query?.toString();

  return requestJson<T>({
    url: `${base}${path}${search ? `?${search}` : ""}`,
    headers: {
      authorization: `Bearer ${request.token}`,
      "stripe-version": STRIPE_API_VERSION,
      accept: "application/json",
    },
    fetchImpl: request.fetchImpl ?? fetch,
    signal: request.signal,
    classifyError: (response) => classifyBillingResponse(response, "Stripe"),
  }).then(({ data }) => data);
}

/* ------------------------------------------------------------------ primitives */

function rawObject(value: unknown, what: string): Raw {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(what);
  return value as Raw;
}

function requiredText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalid(what);
  return value;
}

function optionalText(value: unknown, what: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw invalid(what);
  return value;
}

function currencyOf(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z]{3}$/i.test(value)) throw invalid("devise");
  return value.toUpperCase();
}

function instantFromSeconds(value: unknown, what: string): Date {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw invalid(what);
  return new Date(value * 1000);
}

function optionalInstant(value: unknown, what: string): Date | null {
  if (value === null || value === undefined) return null;
  return instantFromSeconds(value, what);
}

function exponentOf(currency: string): number {
  if (ZERO_DECIMAL.has(currency)) return 0;
  if (THREE_DECIMAL.has(currency)) return 3;
  return 2;
}

/** Converts an integer amount in the currency's minor unit to an exact major unit. */
function amountString(
  minor: unknown,
  currency: string,
  what: string,
  options: { allowNegative?: boolean } = {},
): string {
  if (typeof minor !== "number" || !Number.isInteger(minor)) throw invalid(what);
  if (!options.allowNegative && minor < 0) throw invalid(what);
  const exponent = exponentOf(currency);
  return new Decimal(minor).div(new Decimal(10).pow(exponent)).toFixed(exponent);
}

function zeroAmount(currency: string): string {
  return new Decimal(0).toFixed(exponentOf(currency));
}

function quantityOf(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw invalid(what);
  return new Decimal(value).toFixed();
}

/** Sum of an aggregated tax array; `null` when Stripe does not return one. */
function taxAmount(raw: unknown, currency: string): string | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) throw invalid("taxes");
  let minor = 0;
  for (const entry of raw) {
    const item = rawObject(entry, "taxes");
    if (typeof item.amount !== "number" || !Number.isInteger(item.amount) || item.amount < 0) {
      throw invalid("taxes");
    }
    minor += item.amount;
  }
  return amountString(minor, currency, "taxes");
}

function metadataOf(value: unknown): Record<string, string> {
  if (value === null || value === undefined) return {};
  const raw = rawObject(value, "métadonnées");
  const metadata: Record<string, string> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (typeof item !== "string") throw invalid("métadonnées");
    metadata[key] = item;
  }
  return metadata;
}

function nestedText(value: unknown, path: readonly string[]): string | null {
  let current: unknown = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return null;
    current = (current as Raw)[key];
  }
  return typeof current === "string" && current.length > 0 ? current : null;
}

/** Stripe does not expose a key's mode on the API; restricted/secret keys prefix it. */
function isLiveKey(token: string): boolean {
  return /^(rk|sk)_live_/.test(token);
}

function source(request: BillingRequest, raw: Raw, id: string, dashboardPath: string | null): BillingSource {
  if (typeof raw.livemode !== "boolean") throw invalid("mode");
  return {
    provider: "STRIPE",
    instanceUrl: request.instanceUrl,
    externalId: requiredText(id, "identifiant"),
    url: dashboardPath === null
      ? null
      : `${STRIPE_DASHBOARD_BASE}${raw.livemode ? "" : "/test"}/${dashboardPath}`,
  };
}

/* ------------------------------------------------------------------ pagination */

type StripeListPage = { rows: Raw[]; hasMore: boolean; lastId: string | null };

async function readListPage(
  request: BillingRequest,
  path: string,
  query: URLSearchParams,
  after: string | null,
): Promise<StripeListPage> {
  if (after) query.set("starting_after", after);
  const body = rawObject(await get<Raw>(request, path, query), "liste");
  if (!Array.isArray(body.data) || typeof body.has_more !== "boolean") throw invalid("liste");

  const rows = body.data.map((row) => rawObject(row, "élément de liste"));
  const ids = rows.map((row) => requiredText(row.id, "identifiant"));
  if (rows.length === 0 && body.has_more) throw invalid("curseur");
  return { rows, hasMore: body.has_more, lastId: ids.length > 0 ? ids[ids.length - 1] : null };
}

function hasWindow(request: Pick<BillingPageRequest, "start" | "end">): boolean {
  return request.start.getTime() < request.end.getTime();
}

/** The provider filter is second-precision; `inWindow` enforces the exact window. */
function windowQuery(request: Pick<BillingPageRequest, "start" | "end">): URLSearchParams {
  return new URLSearchParams({
    limit: String(STRIPE_PAGE_LIMIT),
    "created[gte]": String(Math.floor(request.start.getTime() / 1000)),
    "created[lt]": String(Math.ceil(request.end.getTime() / 1000)),
  });
}

function inWindow(raw: Raw, request: Pick<BillingPageRequest, "start" | "end">): boolean {
  const instant = instantFromSeconds(raw.created, "date de création").getTime();
  return instant >= request.start.getTime() && instant < request.end.getTime();
}

/** Reads every page of one list resource for the window, bounded by the caller. */
function pagedListing<T>(
  request: BillingPageRequest,
  path: string,
  normalise: (request: BillingRequest, raw: Raw) => T,
  assert: (record: T) => void,
): Promise<BillingPageOutcome<T>> {
  return collectBillingPages(request, async (cursor) => {
    if (!hasWindow(request)) return { records: [], nextCursor: null };
    const page = await readListPage(request, path, windowQuery(request), cursor);
    const records = page.rows
      .filter((row) => inWindow(row, request))
      .map((row) => normalise(request, row));
    records.forEach(assert);
    return { records, nextCursor: page.hasMore ? page.lastId : null };
  });
}

/* ------------------------------------------------------------------ records */

function normaliseCustomer(request: BillingRequest, raw: Raw): BillingCustomer {
  const id = requiredText(raw.id, "client");
  return {
    source: source(request, raw, id, `customers/${id}`),
    name: optionalText(raw.name, "nom du client"),
    createdAt: instantFromSeconds(raw.created, "client"),
  };
}

function normaliseInvoiceLine(raw: Raw, currency: string): BillingInvoiceLine {
  const period = raw.period === null || raw.period === undefined ? null : rawObject(raw.period, "période");
  return {
    externalId: requiredText(raw.id, "ligne de facture"),
    description: optionalText(raw.description, "description"),
    quantity: optionalText(raw.quantity_decimal, "quantité") ?? quantityOf(raw.quantity, "quantité"),
    amount: amountString(raw.amount, currency, "montant de ligne"),
    periodStart: period ? optionalInstant(period.start, "début de période") : null,
    periodEnd: period ? optionalInstant(period.end, "fin de période") : null,
  };
}

function normaliseCreditNoteLine(raw: Raw, currency: string): BillingInvoiceLine {
  return {
    externalId: requiredText(raw.id, "ligne d'avoir"),
    description: optionalText(raw.description, "description"),
    quantity: quantityOf(raw.quantity, "quantité"),
    amount: amountString(raw.amount, currency, "montant de ligne"),
    periodStart: null,
    periodEnd: null,
  };
}

const MAX_LINE_PAGES_ERROR = "lignes trop nombreuses";

async function readAllLines(request: BillingRequest, path: string): Promise<Raw[]> {
  const rows: Raw[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < MAX_LINE_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(STRIPE_PAGE_LIMIT) });
    const result = await readListPage(request, path, query, cursor);
    rows.push(...result.rows);
    if (!result.hasMore) return rows;
    cursor = result.lastId;
  }

  throw invalid(MAX_LINE_PAGES_ERROR);
}

async function normaliseInvoice(request: BillingRequest, raw: Raw): Promise<BillingInvoice> {
  const id = requiredText(raw.id, "facture");
  const currency = currencyOf(raw.currency);
  const status = requiredText(raw.status, "statut de facture").toUpperCase();
  if (!(BILLING_INVOICE_STATUSES as readonly string[]).includes(status)) throw invalid("statut de facture");
  const transitions = raw.status_transitions === null || raw.status_transitions === undefined
    ? {}
    : rawObject(raw.status_transitions, "transitions");
  const lines = await readAllLines(request, `/invoices/${id}/lines`);

  const invoice: BillingInvoice = {
    source: source(request, raw, id, `invoices/${id}`),
    kind: "INVOICE",
    creditNoteForId: null,
    customerId: optionalText(raw.customer, "client"),
    number: optionalText(raw.number, "numéro"),
    status: status as BillingInvoice["status"],
    currency,
    total: amountString(raw.total, currency, "total"),
    tax: taxAmount(raw.total_taxes, currency),
    amountPaid: amountString(raw.amount_paid, currency, "montant payé"),
    amountDue: amountString(raw.amount_due, currency, "montant dû"),
    issuedAt:
      optionalInstant(raw.effective_at, "émission") ??
      optionalInstant(transitions.finalized_at, "émission"),
    dueAt: optionalInstant(raw.due_date, "échéance"),
    metadata: metadataOf(raw.metadata),
    lines: lines.map((line) => normaliseInvoiceLine(line, currency)),
  };

  assertBillingInvoice(invoice);
  return invoice;
}

async function normaliseCreditNote(request: BillingRequest, raw: Raw): Promise<BillingInvoice> {
  const id = requiredText(raw.id, "avoir");
  const currency = currencyOf(raw.currency);
  const invoiceId = requiredText(raw.invoice, "facture de l'avoir");
  const rawStatus = requiredText(raw.status, "statut d'avoir");
  let status: BillingInvoice["status"];
  if (rawStatus === "issued") status = "PAID";
  else if (rawStatus === "void") status = "VOID";
  else throw invalid("statut d'avoir");
  const created = instantFromSeconds(raw.created, "avoir");
  const lines = await readAllLines(request, `/credit_notes/${id}/lines`);
  const zero = zeroAmount(currency);

  const creditNote: BillingInvoice = {
    source: source(request, raw, id, `invoices/${invoiceId}`),
    kind: "CREDIT_NOTE",
    creditNoteForId: invoiceId,
    customerId: optionalText(raw.customer, "client"),
    number: optionalText(raw.number, "numéro"),
    status,
    currency,
    total: amountString(raw.total ?? raw.amount, currency, "total"),
    tax: taxAmount(raw.total_taxes, currency),
    amountPaid: zero,
    amountDue: zero,
    issuedAt: optionalInstant(raw.effective_at, "émission") ?? created,
    dueAt: null,
    metadata: metadataOf(raw.metadata),
    lines: lines.map((line) => normaliseCreditNoteLine(line, currency)),
  };

  assertBillingInvoice(creditNote);
  return creditNote;
}

const INVOICE_CURSOR = "in:";
const CREDIT_NOTE_START = "cn";
const CREDIT_NOTE_CURSOR = "cn:";

type InvoicePosition = { phase: "invoices" | "credit_notes"; after: string | null };

/** A cursor resumes either the invoice list or the credit-note list, without a gap. */
function parseInvoiceCursor(cursor: string | null): InvoicePosition {
  if (cursor === null) return { phase: "invoices", after: null };
  if (cursor === CREDIT_NOTE_START) return { phase: "credit_notes", after: null };
  if (cursor.startsWith(INVOICE_CURSOR) && cursor.length > INVOICE_CURSOR.length) {
    return { phase: "invoices", after: cursor.slice(INVOICE_CURSOR.length) };
  }
  if (cursor.startsWith(CREDIT_NOTE_CURSOR) && cursor.length > CREDIT_NOTE_CURSOR.length) {
    return { phase: "credit_notes", after: cursor.slice(CREDIT_NOTE_CURSOR.length) };
  }
  throw invalid("curseur de factures");
}

function listInvoices(request: BillingPageRequest): Promise<BillingPageOutcome<BillingInvoice>> {
  return collectBillingPages(request, async (cursor) => {
    if (!hasWindow(request)) return { records: [], nextCursor: null };
    const position = parseInvoiceCursor(cursor);

    if (position.phase === "invoices") {
      const page = await readListPage(request, "/invoices", windowQuery(request), position.after);
      const records: BillingInvoice[] = [];
      for (const row of page.rows) {
        if (!inWindow(row, request)) continue;
        records.push(await normaliseInvoice(request, row));
      }
      if (!page.hasMore) return { records, nextCursor: CREDIT_NOTE_START };
      if (page.lastId === null) throw invalid("curseur de factures");
      return { records, nextCursor: `${INVOICE_CURSOR}${page.lastId}` };
    }

    const page = await readListPage(request, "/credit_notes", windowQuery(request), position.after);
    const records: BillingInvoice[] = [];
    for (const row of page.rows) {
      if (!inWindow(row, request)) continue;
      records.push(await normaliseCreditNote(request, row));
    }
    if (!page.hasMore) return { records, nextCursor: null };
    if (page.lastId === null) throw invalid("curseur d'avoirs");
    return { records, nextCursor: `${CREDIT_NOTE_CURSOR}${page.lastId}` };
  });
}

function normalisePayment(request: BillingRequest, raw: Raw): BillingPayment {
  const id = requiredText(raw.id, "paiement");
  const currency = currencyOf(raw.currency);
  const status = requiredText(raw.status, "statut de paiement").toUpperCase();
  if (!(BILLING_PAYMENT_STATUSES as readonly string[]).includes(status)) throw invalid("statut de paiement");

  const payment: BillingPayment = {
    source: source(request, raw, id, `payments/${id}`),
    // Stripe's charge has no invoice link in this API version: unknown, never guessed.
    invoiceId: null,
    customerId: optionalText(raw.customer, "client"),
    status: status as BillingPayment["status"],
    amount: amountString(raw.amount, currency, "montant"),
    currency,
    createdAt: instantFromSeconds(raw.created, "paiement"),
  };

  assertBillingPayment(payment);
  return payment;
}

const REFUND_STATUSES: Record<string, BillingRefund["status"]> = {
  pending: "PENDING",
  requires_action: "PENDING",
  succeeded: "SUCCEEDED",
  failed: "FAILED",
  canceled: "CANCELLED",
};

function normaliseRefund(request: BillingRequest, raw: Raw): BillingRefund {
  const id = requiredText(raw.id, "remboursement");
  const currency = currencyOf(raw.currency);
  const rawStatus = requiredText(raw.status, "statut de remboursement");
  const status = REFUND_STATUSES[rawStatus];
  if (!status) throw invalid("statut de remboursement");
  const paymentId = optionalText(raw.charge, "paiement du remboursement") ??
    optionalText(raw.payment_intent, "paiement du remboursement");
  if (paymentId === null) throw invalid("paiement du remboursement");
  const chargeId = optionalText(raw.charge, "paiement du remboursement");

  const refund: BillingRefund = {
    source: source(request, raw, id, chargeId === null ? null : `payments/${chargeId}`),
    paymentId,
    // Unknown for the same reason as payments; never guessed from metadata.
    invoiceId: null,
    status,
    amount: amountString(raw.amount, currency, "montant"),
    currency,
    createdAt: instantFromSeconds(raw.created, "remboursement"),
  };

  assertBillingRefund(refund);
  return refund;
}

/* ------------------------------------------------------------------ adapter */

export const stripeAdapter = {
  provider: "STRIPE",
  requiredScopes: STRIPE_REQUIRED_SCOPES,

  async testAuth(request) {
    const account = rawObject(await get<Raw>(request, "/account"), "compte");
    const id = requiredText(account.id, "compte");
    return {
      accountLabel:
        nestedText(account, ["settings", "dashboard", "display_name"]) ??
        nestedText(account, ["business_profile", "name"]) ??
        id,
      grantedScopes: null,
      live: isLiveKey(request.token),
    };
  },

  listCustomers: (request) => pagedListing(request, "/customers", normaliseCustomer, assertBillingCustomer),
  listInvoices,
  listPayments: (request) => pagedListing(request, "/charges", normalisePayment, assertBillingPayment),
  listRefunds: (request) => pagedListing(request, "/refunds", normaliseRefund, assertBillingRefund),
} satisfies BillingProviderAdapter;

/* ------------------------------------------------------------------ reconciliation totals */

export type StripeWindowTotals = {
  /** Net of `charge` and `refund` balance transactions per uppercase currency, exact. */
  totals: Map<string, Decimal>;
  /** False when the bound or a refusal cut the read: the totals are then not comparable. */
  complete: boolean;
};

type BalanceRecord = { currency: string; amount: Decimal };

const RECONCILED_BALANCE_TYPES = new Set(["charge", "refund"]);

function normaliseBalanceTransaction(raw: Raw): BalanceRecord {
  const currency = currencyOf(raw.currency);
  const amount = new Decimal(
    amountString(raw.amount, currency, "montant de transaction", { allowNegative: true }),
  );
  return { currency, amount };
}

/**
 * Provider side of the cash reconciliation: balance transactions of type `charge` and
 * `refund` created inside the window, summed (signed) per currency.
 */
export async function listStripeWindowTotals(
  request: Omit<BillingPageRequest, "cursor">,
): Promise<StripeWindowTotals> {
  const outcome = await collectBillingPages(
    { cursor: null, maxPages: request.maxPages },
    async (cursor) => {
      if (!hasWindow(request)) return { records: [], nextCursor: null };
      const page = await readListPage(request, "/balance_transactions", windowQuery(request), cursor);
      const records = page.rows
        .filter((row) => inWindow(row, request))
        .filter((row) => {
          const type = requiredText(row.type, "type de transaction");
          return RECONCILED_BALANCE_TYPES.has(type);
        })
        .map(normaliseBalanceTransaction);
      return { records, nextCursor: page.hasMore ? page.lastId : null };
    },
  );

  const totals = new Map<string, Decimal>();
  for (const record of outcome.records) {
    totals.set(record.currency, (totals.get(record.currency) ?? new Decimal(0)).plus(record.amount));
  }
  return { totals, complete: outcome.stoppedBy === null };
}
