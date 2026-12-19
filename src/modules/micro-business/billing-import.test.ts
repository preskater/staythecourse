import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "@/modules/integrations/adapter";
import type {
  BillingCustomer,
  BillingInvoice,
  BillingPageOutcome,
  BillingPayment,
  BillingRefund,
} from "@/modules/integrations/billing-adapter";

/**
 * Stripe billing import (M16-02), end to end from a fake adapter to fake tables that
 * honour the unique keys the way PostgreSQL would. "A re-run creates nothing new" is
 * checked on the rows, not assumed. No test reaches Stripe or a database.
 */

type Row = Record<string, unknown>;

const customers = new Map<string, Row>();
const invoices = new Map<string, Row>();
const lines = new Map<string, Row>();
const payments = new Map<string, Row>();
const refunds = new Map<string, Row>();
const projects: Row[] = [];
const decisions: Row[] = [];
const syncCalls: Row[] = [];
let nextId = 1;

const keyOf = (where: { connectionId_externalId: { connectionId: string; externalId: string } }) =>
  `${where.connectionId_externalId.connectionId}|${where.connectionId_externalId.externalId}`;

function upsertRow(table: Map<string, Row>, args: { where: { connectionId_externalId: { connectionId: string; externalId: string } }; create: Row; update: Row; select?: { id: boolean } }) {
  const key = keyOf(args.where);
  const existing = table.get(key);
  if (existing) {
    Object.assign(existing, args.update);
    return args.select?.id ? { id: existing.id } : existing;
  }
  const row = { ...args.create, id: `id-${nextId++}` };
  table.set(key, row);
  return args.select?.id ? { id: row.id } : row;
}

function groupBy(
  table: Map<string, Row>,
  args: {
    where: {
      workspaceId: string;
      connectionId: string;
      status: string;
      providerCreatedAt: { gte: Date; lt: Date };
    };
  },
) {
  const sums = new Map<string, Decimal>();
  for (const row of table.values()) {
    const { where } = args;
    const at = row.providerCreatedAt as Date;
    if (
      row.workspaceId !== where.workspaceId ||
      row.connectionId !== where.connectionId ||
      row.status !== where.status ||
      at < where.providerCreatedAt.gte ||
      at >= where.providerCreatedAt.lt
    ) {
      continue;
    }
    const currency = row.currency as string;
    sums.set(currency, (sums.get(currency) ?? new Decimal(0)).plus(row.amount as Decimal));
  }
  return [...sums].map(([currency, amount]) => ({ currency, _sum: { amount } }));
}

const matchesWhere = (row: Row, where: Record<string, unknown>) =>
  Object.entries(where).every(([key, value]) => {
    const field = row[key];
    if (value === null) return field === null || field === undefined;
    if (typeof value === "object" && value !== null && "in" in value) {
      return (value as { in: unknown[] }).in.includes(field);
    }
    return field === value;
  });

const prisma = {
  project: {
    findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
      projects.filter((row) => matchesWhere(row, args.where)),
    ),
  },
  billingInvoiceMatchDecision: {
    createMany: vi.fn(async (args: { data: Row[] }) => {
      decisions.push(...args.data);
      return { count: args.data.length };
    }),
  },
  billingCustomer: {
    upsert: vi.fn(async (args: Parameters<typeof upsertRow>[1]) => upsertRow(customers, args)),
  },
  billingInvoice: {
    upsert: vi.fn(async (args: Parameters<typeof upsertRow>[1]) => upsertRow(invoices, args)),
    findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
      [...invoices.values()].filter((row) => matchesWhere(row, args.where)),
    ),
    updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Row }) => {
      const hit = [...invoices.values()].filter((row) => matchesWhere(row, args.where));
      hit.forEach((row) => Object.assign(row, args.data));
      return { count: hit.length };
    }),
  },
  billingInvoiceLine: {
    deleteMany: vi.fn(async (args: { where: { invoiceId: string } }) => {
      let count = 0;
      for (const [key, row] of lines) {
        if (row.invoiceId === args.where.invoiceId) {
          lines.delete(key);
          count += 1;
        }
      }
      return { count };
    }),
    createMany: vi.fn(async (args: { data: Row[] }) => {
      for (const row of args.data) {
        lines.set(`${row.invoiceId}|${row.externalId}`, { ...row, id: `line-${nextId++}` });
      }
      return { count: args.data.length };
    }),
  },
  billingPayment: {
    upsert: vi.fn(async (args: Parameters<typeof upsertRow>[1]) => upsertRow(payments, args)),
    groupBy: vi.fn(async (args: Parameters<typeof groupBy>[1]) => groupBy(payments, args)),
  },
  billingRefund: {
    upsert: vi.fn(async (args: Parameters<typeof upsertRow>[1]) => upsertRow(refunds, args)),
    groupBy: vi.fn(async (args: Parameters<typeof groupBy>[1]) => groupBy(refunds, args)),
  },
  billingConnection: {
    updateMany: vi.fn(async (args: Row) => {
      syncCalls.push(args);
      return { count: 1 };
    }),
  },
  $transaction: vi.fn(async (work: Promise<unknown>[] | ((tx: unknown) => unknown)) =>
    Array.isArray(work) ? Promise.all(work) : work(prisma),
  ),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const auditMock = vi.fn(async (entry: unknown) => {
  void entry;
});
vi.mock("@/modules/audit/repository", () => ({ recordAuditEventSafely: auditMock }));
// Module gate (M19-07): runs with the module available unless a test overrides it.
const moduleAvailabilityMock = vi.fn(async (...args: unknown[]) => {
  void args;
  return "AVAILABLE";
});
vi.mock("@/modules/catalog/repository", () => ({
  readWorkspaceModuleAvailability: (...args: unknown[]) => moduleAvailabilityMock(...args),
}));

const { importStripeBilling } = await import("./billing-import");

const TOKEN = "rk_test_fictitious_stripe_key";
const AT = new Date("2026-12-14T10:00:00Z");
const START = new Date("2026-10-01T00:00:00Z");
const END = new Date("2026-11-01T00:00:00Z");

const source = (externalId: string) => ({
  provider: "STRIPE" as const,
  instanceUrl: "",
  externalId,
  url: null,
});

const customer = { source: source("cus_1"), name: "Client Fictif", createdAt: new Date("2026-10-02T00:00:00Z") };

const invoice = {
  source: source("in_1"),
  kind: "INVOICE" as const,
  creditNoteForId: null,
  customerId: "cus_1",
  number: "F-1",
  status: "OPEN" as const,
  currency: "EUR",
  total: "120.00",
  tax: "20.00",
  amountPaid: "0.00",
  amountDue: "120.00",
  issuedAt: new Date("2026-10-02T00:00:00Z"),
  dueAt: new Date("2026-10-30T00:00:00Z"),
  metadata: { project_ref: "proj-1" },
  lines: [
    {
      externalId: "il_1",
      description: "Développement",
      quantity: "3",
      amount: "120.00",
      periodStart: new Date("2026-10-01T00:00:00Z"),
      periodEnd: new Date("2026-10-31T00:00:00Z"),
    },
    { externalId: "il_2", description: null, quantity: null, amount: "0.00", periodStart: null, periodEnd: null },
  ],
};

const creditNote = {
  ...invoice,
  source: source("cn_1"),
  kind: "CREDIT_NOTE" as const,
  creditNoteForId: "in_1",
  number: "A-1",
  total: "10.00",
  tax: null,
  amountPaid: "0.00",
  amountDue: "0.00",
  dueAt: null,
  metadata: {},
  lines: [],
};

const payment = {
  source: source("ch_1"),
  invoiceId: null,
  customerId: "cus_1",
  status: "SUCCEEDED" as const,
  amount: "100.00",
  currency: "EUR",
  createdAt: new Date("2026-10-05T00:00:00Z"),
};

const pendingPayment = { ...payment, source: source("ch_2"), status: "PENDING" as const, amount: "20.00" };

const refund = {
  source: source("re_1"),
  paymentId: "ch_1",
  invoiceId: null,
  status: "SUCCEEDED" as const,
  amount: "5.00",
  currency: "EUR",
  createdAt: new Date("2026-10-06T00:00:00Z"),
};

const failedRefund = { ...refund, source: source("re_2"), status: "FAILED" as const, amount: "2.00" };

function outcome<T>(records: T[], overrides: Partial<BillingPageOutcome<T>> = {}): BillingPageOutcome<T> {
  return { records, nextCursor: null, stoppedBy: null, pagesRead: 1, fetchedAt: AT, ...overrides };
}

type AdapterOverrides = {
  customers?: () => Promise<BillingPageOutcome<BillingCustomer>>;
  invoices?: () => Promise<BillingPageOutcome<BillingInvoice>>;
  payments?: () => Promise<BillingPageOutcome<BillingPayment>>;
  refunds?: () => Promise<BillingPageOutcome<BillingRefund>>;
};

function adapterFor(overrides: AdapterOverrides = {}) {
  return {
    listCustomers: vi.fn(overrides.customers ?? (async () => outcome([customer]))),
    listInvoices: vi.fn(overrides.invoices ?? (async () => outcome([invoice, creditNote]))),
    listPayments: vi.fn(overrides.payments ?? (async () => outcome([payment, pendingPayment]))),
    listRefunds: vi.fn(overrides.refunds ?? (async () => outcome([refund, failedRefund]))),
  };
}

const totals = (values: Record<string, string>, complete = true) => async () => ({
  totals: new Map(Object.entries(values).map(([currency, amount]) => [currency, new Decimal(amount)])),
  complete,
});

const baseInput = {
  workspaceId: "ws-1",
  actorId: "user-1",
  connectionId: "conn-1",
  token: TOKEN,
  instanceUrl: "",
  start: START,
  end: END,
};

beforeEach(() => {
  for (const table of [customers, invoices, lines, payments, refunds]) table.clear();
  projects.length = 0;
  decisions.length = 0;
  syncCalls.length = 0;
  auditMock.mockClear();
  vi.clearAllMocks();
});

describe("importStripeBilling", () => {
  it("imports every listing, keeps provider snapshots separate and reconciles cash", async () => {
    const adapter = adapterFor();
    const result = await importStripeBilling(
      baseInput,
      { adapter, windowTotals: totals({ EUR: "95.00" }), now: () => AT },
    );

    expect(result).toMatchObject({
      customers: { imported: 1, nextCursor: null, stoppedBy: null },
      invoices: { imported: 2, nextCursor: null, stoppedBy: null },
      payments: { imported: 2, nextCursor: null, stoppedBy: null },
      refunds: { imported: 2, nextCursor: null, stoppedBy: null },
      matched: { metadataMatched: 0, parentMatched: 0 },
      reconciliation: {
        status: "RECONCILED",
        currencies: [
          { currency: "EUR", imported: "95", provider: "95", difference: "0", withinTolerance: true },
        ],
      },
    });

    expect(customers.size).toBe(1);
    expect(invoices.size).toBe(2);
    expect(lines.size).toBe(2);
    expect(payments.size).toBe(2);
    expect(refunds.size).toBe(2);

    const storedInvoice = invoices.get("conn-1|in_1")!;
    expect(storedInvoice).toMatchObject({
      kind: "INVOICE",
      status: "OPEN",
      currency: "EUR",
      metadata: { project_ref: "proj-1" },
      provider: "STRIPE",
      externalId: "in_1",
    });
    expect((storedInvoice.total as Decimal).toString()).toBe("120");
    expect(invoices.get("conn-1|cn_1")).toMatchObject({
      kind: "CREDIT_NOTE",
      creditNoteForExternalId: "in_1",
    });
    expect([...lines.values()].map((line) => [line.externalId, line.position])).toEqual([
      ["il_1", 0],
      ["il_2", 1],
    ]);

    expect(syncCalls[0]).toEqual({
      where: { id: "conn-1", workspaceId: "ws-1" },
      data: { lastSyncedAt: AT, lastSyncError: null },
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "billing.sync",
        entityType: "INTEGRATION",
        entityId: "conn-1",
        outcome: "SUCCESS",
        metadata: expect.objectContaining({
          provider: "STRIPE",
          customers: 1,
          invoices: 2,
          payments: 2,
          refunds: 2,
          reconciliation: "RECONCILED",
        }),
      }),
    );
    expect(JSON.stringify([...customers, ...invoices, ...payments, ...refunds]))
      .not.toContain(TOKEN);
  });

  it("re-running a window updates in place and replaces invoice lines instead of duplicating", async () => {
    const adapter = adapterFor();
    await importStripeBilling(baseInput, { adapter, windowTotals: totals({ EUR: "95.00" }), now: () => AT });

    const changedInvoice = {
      ...invoice,
      status: "PAID" as const,
      amountPaid: "120.00",
      amountDue: "0.00",
      metadata: { project_ref: "proj-2" },
      lines: [
        { ...invoice.lines[0], amount: "110.00" },
        { ...invoice.lines[0], externalId: "il_3", amount: "10.00" },
      ],
    };
    const secondAdapter = adapterFor({
      invoices: async () => outcome([changedInvoice, creditNote]),
    });
    const second = await importStripeBilling(baseInput, {
      adapter: secondAdapter,
      windowTotals: totals({ EUR: "95.00" }),
      now: () => AT,
    });

    expect(second.invoices.imported).toBe(2);
    expect(invoices.size).toBe(2);
    expect(lines.size).toBe(2);
    expect([...lines.values()].map((line) => line.externalId).sort()).toEqual(["il_1", "il_3"]);
    expect(invoices.get("conn-1|in_1")).toMatchObject({
      status: "PAID",
      metadata: { project_ref: "proj-2" },
    });
    expect((invoices.get("conn-1|in_1")!.amountPaid as Decimal).toString()).toBe("120");
  });

  it("returns resumable cursors on a partial read and reports reconciliation incomplete", async () => {
    const adapter = adapterFor({
      payments: async () =>
        outcome([payment], { nextCursor: "ch_9", stoppedBy: "RATE_LIMITED", pagesRead: 1 }),
    });
    const windowTotals = vi.fn(totals({ EUR: "100.00" }));
    const result = await importStripeBilling(
      { ...baseInput, cursors: { payments: "ch_5" }, maxPages: 2 },
      { adapter, windowTotals, now: () => AT },
    );

    expect(adapter.listPayments).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: "ch_5", maxPages: 2, start: START, end: END }),
    );
    expect(adapter.listCustomers).toHaveBeenCalledWith(expect.objectContaining({ cursor: null }));
    expect(result.payments).toEqual({ imported: 1, nextCursor: "ch_9", stoppedBy: "RATE_LIMITED" });
    expect(result.reconciliation).toEqual({ status: "INCOMPLETE", currencies: [] });
    expect(windowTotals).not.toHaveBeenCalled();
    expect(payments.size).toBe(1);
    expect(syncCalls[0]).toEqual({
      where: { id: "conn-1", workspaceId: "ws-1" },
      data: { lastSyncError: "RATE_LIMITED" },
    });
  });

  it("reports a mismatch or an incomplete provider total honestly", async () => {
    const mismatch = await importStripeBilling(baseInput, {
      adapter: adapterFor(),
      windowTotals: totals({ EUR: "99.00" }),
      now: () => AT,
    });
    expect(mismatch.reconciliation.status).toBe("MISMATCH");

    const incomplete = await importStripeBilling(baseInput, {
      adapter: adapterFor(),
      windowTotals: totals({ EUR: "95.00" }, false),
      now: () => AT,
    });
    expect(incomplete.reconciliation.status).toBe("INCOMPLETE");
  });

  it("audits and records a provider refusal, then rethrows it without leaking the key", async () => {
    const adapter = adapterFor({
      invoices: async () => {
        throw new ProviderError("UNAUTHORIZED", "Clé Stripe invalide ou révoquée.", { status: 401 });
      },
    });

    await expect(
      importStripeBilling(baseInput, { adapter, windowTotals: totals({ EUR: "95.00" }), now: () => AT }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "billing.sync",
        outcome: "FAILED",
        metadata: expect.objectContaining({ provider: "STRIPE", error: "UNAUTHORIZED" }),
      }),
    );
    expect(syncCalls[0]).toEqual({
      where: { id: "conn-1", workspaceId: "ws-1" },
      data: { lastSyncError: "UNAUTHORIZED" },
    });
    expect(JSON.stringify(auditMock.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify([...customers, ...invoices, ...payments, ...refunds])).not.toContain(TOKEN);
  });

  it("auto-assigns an exact metadata match after the upserts and records the decision", async () => {
    projects.push({
      id: "proj-1",
      workspaceId: "ws-1",
      name: "Projet Fictif",
      billingReference: "PROJ-1",
      clientId: null,
      billingModel: "FIXED_PRICE",
      status: "ACTIVE",
      currency: "EUR",
      startDate: null,
      endDate: null,
      notes: null,
      archivedAt: null,
      client: null,
    });
    const adapter = adapterFor({
      invoices: async () =>
        outcome([{ ...invoice, metadata: { project_ref: "PROJ-1" } }]),
    });
    const imported = await importStripeBilling(baseInput, {
      adapter,
      windowTotals: totals({ EUR: "95.00" }),
      now: () => AT,
    });

    expect(imported.matched).toEqual({ metadataMatched: 1, parentMatched: 0 });
    expect(invoices.get("conn-1|in_1")).toMatchObject({ projectId: "proj-1" });
    expect(decisions).toEqual([
      expect.objectContaining({
        workspaceId: "ws-1",
        invoiceId: invoices.get("conn-1|in_1")!.id,
        projectId: "proj-1",
        decision: "METADATA_MATCH",
        actorId: null,
        basis: { kind: "metadata", key: "project_ref", value: "PROJ-1" },
      }),
    ]);
  });

  it("handles an empty window without inventing rows", async () => {
    const adapter = adapterFor({
      customers: async () => outcome([]),
      invoices: async () => outcome([]),
      payments: async () => outcome([]),
      refunds: async () => outcome([]),
    });
    const result = await importStripeBilling(baseInput, {
      adapter,
      windowTotals: totals({}),
      now: () => AT,
    });

    expect(result).toMatchObject({
      customers: { imported: 0 },
      invoices: { imported: 0 },
      payments: { imported: 0 },
      refunds: { imported: 0 },
    });
    expect(customers.size + invoices.size + lines.size + payments.size + refunds.size).toBe(0);
  });
});
