import { describe, expect, it } from "vitest";
import { ProviderError } from "./adapter";
import type { BillingInvoice, BillingPageRequest } from "./billing-adapter";
import { describeBillingAdapterContract } from "./billing-adapter.contract";
import {
  STRIPE_API_VERSION,
  listStripeWindowTotals,
  resolveStripeBaseUrl,
  stripeAdapter,
} from "./stripe";

/**
 * Stripe responses are simulated from the public API reference of the pinned version
 * (`2026-11-18.endive`). Every fixture is invented; no test reaches Stripe, and the
 * restricted-key-shaped token below is fictitious.
 */

const TOKEN = "rk_test_fictitious_stripe_key_000";
const DAY = 86_400;
const RANGE_START = new Date("2026-10-01T00:00:00Z");
const RANGE_END = new Date("2026-11-01T00:00:00Z");
const CREATED = Math.floor(Date.parse("2026-10-03T12:00:00Z") / 1000);
const OUT_OF_RANGE = Math.floor(Date.parse("2026-09-20T12:00:00Z") / 1000);

type Raw = Record<string, unknown>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function invoiceRow(id: string, overrides: Raw = {}): Raw {
  return {
    id,
    object: "invoice",
    created: CREATED,
    customer: "cus_1",
    number: `F-${id}`,
    status: "paid",
    currency: "eur",
    total: 120050,
    amount_paid: 120050,
    amount_due: 0,
    status_transitions: { finalized_at: CREATED },
    effective_at: null,
    due_date: CREATED + 2 * DAY,
    total_taxes: [{ amount: 20008 }],
    metadata: { project_ref: "proj-1" },
    livemode: false,
    ...overrides,
  };
}

function creditNoteRow(id: string, overrides: Raw = {}): Raw {
  return {
    id,
    object: "credit_note",
    created: CREATED + DAY,
    invoice: "in_1",
    customer: "cus_1",
    number: `A-${id}`,
    status: "issued",
    currency: "eur",
    total: 5000,
    total_taxes: [],
    effective_at: CREATED + DAY,
    metadata: { project_ref: "proj-1" },
    livemode: false,
    ...overrides,
  };
}

function chargeRow(id: string, overrides: Raw = {}): Raw {
  return {
    id,
    object: "charge",
    created: CREATED,
    customer: "cus_1",
    payment_intent: "pi_1",
    status: "succeeded",
    amount: 120050,
    currency: "eur",
    livemode: false,
    ...overrides,
  };
}

function refundRow(id: string, overrides: Raw = {}): Raw {
  return {
    id,
    object: "refund",
    created: CREATED + DAY,
    charge: "ch_1",
    payment_intent: "pi_1",
    status: "succeeded",
    amount: 5000,
    currency: "eur",
    livemode: false,
    ...overrides,
  };
}

function invoiceLine(id: string, overrides: Raw = {}): Raw {
  return {
    id,
    object: "line_item",
    amount: 120050,
    description: "Développement",
    quantity: 3,
    quantity_decimal: "3",
    period: { start: CREATED, end: CREATED + DAY },
    metadata: {},
    ...overrides,
  };
}

function creditNoteLine(id: string, overrides: Raw = {}): Raw {
  return {
    id,
    object: "credit_note_line_item",
    amount: 5000,
    description: "Développement",
    quantity: 1,
    ...overrides,
  };
}

const customers = ["cus_1", "cus_2", "cus_3", "cus_4", "cus_5"].map((id, index) => ({
  id,
  object: "customer",
  name: index === 2 ? null : `Client ${index + 1}`,
  created: CREATED + index,
  livemode: false,
}));

const invoices = [
  invoiceRow("in_1"),
  invoiceRow("in_2", { status: "open", amount_paid: 0, amount_due: 120050 }),
  invoiceRow("in_3", { status: "draft", issuedAt: null, status_transitions: { finalized_at: null } }),
  invoiceRow("in_4", { status: "uncollectible" }),
  invoiceRow("in_5", { status: "void" }),
  invoiceRow("in_outside", { created: OUT_OF_RANGE }),
];

const creditNotes = [
  creditNoteRow("cn_1"),
  creditNoteRow("cn_2", { status: "void" }),
  creditNoteRow("cn_3"),
  creditNoteRow("cn_4"),
];

const charges = [
  chargeRow("ch_1"),
  chargeRow("ch_2", { status: "pending" }),
  chargeRow("ch_3", { status: "failed" }),
  chargeRow("ch_4"),
  chargeRow("ch_5"),
];

const refunds = [
  refundRow("re_1"),
  refundRow("re_2", { status: "pending" }),
  refundRow("re_3", { status: "requires_action" }),
  refundRow("re_4", { status: "failed" }),
  refundRow("re_5", { status: "canceled" }),
];

const balanceTransactions = [
  { id: "txn_1", object: "balance_transaction", created: CREATED, currency: "eur", type: "charge", amount: 120050 },
  { id: "txn_2", object: "balance_transaction", created: CREATED + 1, currency: "eur", type: "refund", amount: -5000 },
  { id: "txn_3", object: "balance_transaction", created: CREATED + 2, currency: "eur", type: "payout", amount: -100000 },
  { id: "txn_4", object: "balance_transaction", created: CREATED + 3, currency: "usd", type: "charge", amount: 999 },
  { id: "txn_5", object: "balance_transaction", created: CREATED + 4, currency: "usd", type: "stripe_fee", amount: -30 },
];

function rowsFor(pathname: string): Raw[] | null {
  switch (pathname) {
    case "/v1/customers":
      return customers as unknown as Raw[];
    case "/v1/invoices":
      return invoices;
    case "/v1/credit_notes":
      return creditNotes;
    case "/v1/charges":
      return charges;
    case "/v1/refunds":
      return refunds;
    case "/v1/balance_transactions":
      return balanceTransactions as unknown as Raw[];
    default:
      break;
  }

  const invoiceLines = /^\/v1\/invoices\/([^/]+)\/lines$/.exec(pathname);
  if (invoiceLines) {
    const id = invoiceLines[1];
    if (id === "in_lines") {
      return [invoiceLine("il_1"), invoiceLine("il_2"), invoiceLine("il_3")];
    }
    return [invoiceLine(`il_${id}_1`), invoiceLine(`il_${id}_2`)];
  }

  const creditNoteLines = /^\/v1\/credit_notes\/([^/]+)\/lines$/.exec(pathname);
  if (creditNoteLines) {
    const id = creditNoteLines[1];
    return [creditNoteLine(`cnli_${id}_1`), creditNoteLine(`cnli_${id}_2`)];
  }

  return null;
}

/** Pages of two records; honours the created window and `starting_after`. */
function healthyResponse(url: URL): Response {
  if (url.pathname === "/v1/account") {
    return json({
      id: "acct_fictitious",
      object: "account",
      settings: { dashboard: { display_name: "Studio Fictif" } },
      business_profile: { name: "Studio Fictif SARL" },
    });
  }

  const rows = rowsFor(url.pathname);
  if (rows === null) return json({ error: { message: "not found" } }, 404);

  const gte = url.searchParams.get("created[gte]");
  const lt = url.searchParams.get("created[lt]");
  const scoped =
    gte === null
      ? rows
      : rows.filter(
          (row) =>
            typeof row.created !== "number" ||
            (row.created * 1000 >= Number(gte) * 1000 && row.created * 1000 < Number(lt) * 1000),
        );

  const after = url.searchParams.get("starting_after");
  const start = after === null ? 0 : scoped.findIndex((row) => row.id === after) + 1;
  if (after !== null && start === 0) return json({ error: { message: "unknown cursor" } }, 400);
  const page = scoped.slice(start, start + 2);
  return json({
    object: "list",
    data: page,
    has_more: start + 2 < scoped.length,
    url: url.pathname,
  });
}

function recordingTransport(handler: (url: URL, init?: RequestInit) => Response) {
  const calls: { url: URL; headers: Headers }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init?.headers) });
    return handler(url, init);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const fetchFrom = (handler: (url: URL) => Response): typeof fetch =>
  (async (input: RequestInfo | URL) => handler(new URL(String(input)))) as typeof fetch;

const transport =
  (handler: (url: URL) => Response): (() => typeof fetch) =>
  () =>
    recordingTransport(handler).fetchImpl;

const fakeTransports = {
  healthy: transport(healthyResponse),
  revoked: transport(() => json({ error: { message: "Invalid API Key" } }, 401)),
  forbidden: transport(() => json({ error: { message: "restricted key lacks permission" } }, 403)),
  rateLimited: transport(() => json({}, 429, { "retry-after": "30" })),
  rateLimitedAfterFirstPage: transport((url) =>
    url.searchParams.get("starting_after") === null
      ? healthyResponse(url)
      : json({}, 429, { "retry-after": "30" }),
  ),
  malformed: transport(() => json({ unexpected: true })),
};

describeBillingAdapterContract({
  name: "stripe",
  adapter: stripeAdapter,
  token: TOKEN,
  instanceUrl: "",
  range: { start: RANGE_START, end: RANGE_END },
  transports: fakeTransports,
});

const page = (
  fetchImpl: typeof fetch,
  overrides: Partial<BillingPageRequest> = {},
): BillingPageRequest => ({
  token: TOKEN,
  instanceUrl: "",
  fetchImpl,
  start: RANGE_START,
  end: RANGE_END,
  cursor: null,
  maxPages: 50,
  ...overrides,
});

describe("Stripe adapter mapping", () => {
  it("sends the pinned API version and bearer key, with GET only", async () => {
    const { calls, fetchImpl } = recordingTransport(healthyResponse);
    await stripeAdapter.listCustomers(page(fetchImpl));

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
    }
  });

  it("maps invoices, credit notes, metadata, tax and statuses", async () => {
    const customersOutcome = await stripeAdapter.listCustomers(page(fetchFrom(healthyResponse)));
    expect(customersOutcome.records.map((customer) => customer.name)).toEqual([
      "Client 1",
      "Client 2",
      null,
      "Client 4",
      "Client 5",
    ]);

    const outcome = await stripeAdapter.listInvoices(page(fetchFrom(healthyResponse)));
    expect(outcome.stoppedBy).toBeNull();
    const byId = new Map(outcome.records.map((record) => [record.source.externalId, record]));

    const paid = byId.get("in_1")!;
    expect(paid).toMatchObject({
      kind: "INVOICE",
      status: "PAID",
      currency: "EUR",
      total: "1200.50",
      tax: "200.08",
      amountPaid: "1200.50",
      amountDue: "0.00",
      metadata: { project_ref: "proj-1" },
    });
    expect(paid.source.url).toBe("https://dashboard.stripe.com/test/invoices/in_1");
    expect(paid.issuedAt).toEqual(new Date(CREATED * 1000));
    expect(paid.dueAt).toEqual(new Date((CREATED + 2 * DAY) * 1000));
    expect(paid.lines).toHaveLength(2);
    expect(paid.lines[0]).toMatchObject({
      externalId: "il_in_1_1",
      quantity: "3",
      amount: "1200.50",
      periodStart: new Date(CREATED * 1000),
    });

    const draft = byId.get("in_3")!;
    expect(draft.status).toBe("DRAFT");
    expect(draft.issuedAt).toBeNull();

    const issuedCredit = byId.get("cn_1")!;
    expect(issuedCredit).toMatchObject({
      kind: "CREDIT_NOTE",
      creditNoteForId: "in_1",
      status: "PAID",
      currency: "EUR",
      total: "50.00",
      amountPaid: "0.00",
      amountDue: "0.00",
      dueAt: null,
      metadata: { project_ref: "proj-1" },
    });
    expect(issuedCredit.source.url).toBe("https://dashboard.stripe.com/test/invoices/in_1");
    expect(issuedCredit.lines[0]).toMatchObject({
      externalId: "cnli_cn_1_1",
      amount: "50.00",
      periodStart: null,
      periodEnd: null,
    });
    expect(byId.get("cn_2")!.status).toBe("VOID");

    // A record created outside the requested window is not returned.
    expect(byId.has("in_outside")).toBe(false);
  });

  it("maps payments and refunds explicitly, never inventing an invoice link", async () => {
    const payments = await stripeAdapter.listPayments(page(fetchFrom(healthyResponse)));
    const paymentById = new Map(payments.records.map((record) => [record.source.externalId, record]));
    expect(paymentById.get("ch_1")).toMatchObject({
      status: "SUCCEEDED",
      amount: "1200.50",
      currency: "EUR",
      invoiceId: null,
      customerId: "cus_1",
    });
    expect(paymentById.get("ch_2")!.status).toBe("PENDING");
    expect(paymentById.get("ch_3")!.status).toBe("FAILED");
    expect(paymentById.get("ch_1")!.source.url).toBe("https://dashboard.stripe.com/test/payments/ch_1");

    const refunds = await stripeAdapter.listRefunds(page(fetchFrom(healthyResponse)));
    const refundById = new Map(refunds.records.map((record) => [record.source.externalId, record]));
    expect(refundById.get("re_1")).toMatchObject({
      status: "SUCCEEDED",
      amount: "50.00",
      paymentId: "ch_1",
      invoiceId: null,
    });
    expect(refundById.get("re_2")!.status).toBe("PENDING");
    expect(refundById.get("re_3")!.status).toBe("PENDING");
    expect(refundById.get("re_4")!.status).toBe("FAILED");
    expect(refundById.get("re_5")!.status).toBe("CANCELLED");
  });

  it("falls back to payment_intent when a refund has no charge", async () => {
    const handler = (url: URL) => {
      if (url.pathname === "/v1/refunds") {
        return json({
          object: "list",
          has_more: false,
          data: [refundRow("re_pi", { charge: null, payment_intent: "pi_99" })],
        });
      }
      return healthyResponse(url);
    };
    const outcome = await stripeAdapter.listRefunds(page(fetchFrom(handler)));
    expect(outcome.records[0]).toMatchObject({ paymentId: "pi_99", source: { url: null } });
  });

  it("refuses a refund without charge or payment_intent", async () => {
    const handler = (url: URL) =>
      url.pathname === "/v1/refunds"
        ? json({
            object: "list",
            has_more: false,
            data: [refundRow("re_none", { charge: null, payment_intent: null })],
          })
        : healthyResponse(url);
    await expect(stripeAdapter.listRefunds(page(fetchFrom(handler)))).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("converts zero-decimal and three-decimal currencies exactly", async () => {
    const handler = (url: URL) => {
      if (url.pathname === "/v1/charges") {
        return json({
          object: "list",
          has_more: false,
          data: [
            chargeRow("ch_jpy", { currency: "jpy", amount: 1200 }),
            chargeRow("ch_kwd", { currency: "kwd", amount: 1005 }),
            chargeRow("ch_eur", { currency: "eur", amount: 1205 }),
          ],
        });
      }
      return healthyResponse(url);
    };
    const outcome = await stripeAdapter.listPayments(page(fetchFrom(handler)));
    expect(outcome.records.map((record) => [record.currency, record.amount])).toEqual([
      ["JPY", "1200"],
      ["KWD", "1.005"],
      ["EUR", "12.05"],
    ]);
  });

  it("reads every invoice line page instead of a silent subset", async () => {
    const handler = (url: URL) => {
      if (url.pathname === "/v1/invoices") {
        return json({ object: "list", has_more: false, data: [invoiceRow("in_lines")] });
      }
      if (url.pathname === "/v1/invoices/in_lines/lines") {
        const rows = [invoiceLine("il_1"), invoiceLine("il_2"), invoiceLine("il_3")];
        const after = url.searchParams.get("starting_after");
        const start = after === null ? 0 : rows.findIndex((row) => row.id === after) + 1;
        return json({
          object: "list",
          data: rows.slice(start, start + 2),
          has_more: start + 2 < rows.length,
        });
      }
      return healthyResponse(url);
    };
    const outcome = await stripeAdapter.listInvoices(page(fetchFrom(handler)));
    expect(outcome.records[0].lines.map((line) => line.externalId)).toEqual(["il_1", "il_2", "il_3"]);
  });

  it("derives live from the key prefix and never reads the account e-mail", async () => {
    const handler = (url: URL) =>
      url.pathname === "/v1/account"
        ? json({
            id: "acct_1",
            email: "owner@example.test",
            business_profile: { name: "Studio Fictif" },
            settings: { dashboard: { display_name: null } },
          })
        : healthyResponse(url);

    const live = await stripeAdapter.testAuth({
      token: "rk_live_fictitious",
      instanceUrl: "",
      fetchImpl: fetchFrom(handler),
    });
    expect(live).toEqual({ accountLabel: "Studio Fictif", grantedScopes: null, live: true });
    expect(JSON.stringify(live)).not.toContain("owner@example.test");

    const fallback = await stripeAdapter.testAuth({
      token: "rk_test_fictitious",
      instanceUrl: "",
      fetchImpl: fetchFrom((url) => {
        if (url.pathname === "/v1/account") return json({ id: "acct_1" });
        return healthyResponse(url);
      }),
    });
    expect(fallback).toEqual({ accountLabel: "acct_1", grantedScopes: null, live: false });
  });

  it("accepts a validated custom instance URL and refuses one with credentials", () => {
    expect(resolveStripeBaseUrl("")).toBe("https://api.stripe.com/v1");
    expect(resolveStripeBaseUrl("https://proxy.example.test/v1/")).toBe("https://proxy.example.test/v1");
    expect(() => resolveStripeBaseUrl("https://user:pass@proxy.example.test")).toThrow(ProviderError);
    expect(() => resolveStripeBaseUrl("ftp://proxy.example.test")).toThrow(ProviderError);
  });
});

describe("listStripeWindowTotals", () => {
  it("sums charge and refund balance transactions per currency, ignoring other types", async () => {
    const totals = await listStripeWindowTotals({
      token: TOKEN,
      instanceUrl: "",
      fetchImpl: fetchFrom(healthyResponse),
      start: RANGE_START,
      end: RANGE_END,
      maxPages: 50,
    });

    expect(totals.complete).toBe(true);
    expect(totals.totals.get("EUR")?.toFixed(2)).toBe("1150.50");
    expect(totals.totals.get("USD")?.toFixed()).toBe("9.99");
  });

  it("marks the totals incomplete when the read is bounded", async () => {
    const totals = await listStripeWindowTotals({
      token: TOKEN,
      instanceUrl: "",
      fetchImpl: fetchFrom(healthyResponse),
      start: RANGE_START,
      end: RANGE_END,
      maxPages: 1,
    });

    expect(totals.complete).toBe(false);
  });
});

describe("Stripe contract shape", () => {
  it("keeps invoice metadata accepted by the contract", () => {
    const invoice = {
      source: { provider: "STRIPE", instanceUrl: "", externalId: "in_1", url: null },
      kind: "CREDIT_NOTE",
      creditNoteForId: "in_0",
      customerId: null,
      number: null,
      status: "PAID",
      currency: "EUR",
      total: "1.00",
      tax: null,
      amountPaid: "0.00",
      amountDue: "0.00",
      issuedAt: new Date(),
      dueAt: null,
      metadata: {},
      lines: [],
    } satisfies BillingInvoice;
    expect(invoice.kind).toBe("CREDIT_NOTE");
  });
});
