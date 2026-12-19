import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly, toDateOnlyString } from "@/lib/dates";
import type { BusinessExpenseRecord } from "./expenses";
import type { QuoteRecord } from "./quotes";
import type { RevenueDocumentRecord } from "./revenue";

const findImportedInvoices = vi.fn();
const findCustomers = vi.fn();
const listRevenueDocuments = vi.fn();
const listQuotes = vi.fn();
const listBusinessExpenses = vi.fn();

vi.mock("@/lib/db", () => ({
  getPrisma: () => ({
    billingInvoice: { findMany: (...args: unknown[]) => findImportedInvoices(...args) },
    billingCustomer: { findMany: (...args: unknown[]) => findCustomers(...args) },
  }),
}));
vi.mock("./repository", () => ({
  listRevenueDocuments: (...args: unknown[]) => listRevenueDocuments(...args),
  listQuotes: (...args: unknown[]) => listQuotes(...args),
  listBusinessExpenses: (...args: unknown[]) => listBusinessExpenses(...args),
}));

const { loadCashForecastData } = await import("./cash-forecast.repository");

const d = parseDateOnly;
const dec = (value: string) => new Decimal(value);
const AS_OF = d("2026-10-01");

function manualInvoice(overrides: Partial<RevenueDocumentRecord> = {}): RevenueDocumentRecord {
  return {
    id: "doc-1",
    kind: "INVOICE",
    projectId: "p-1",
    projectName: "Refonte",
    clientId: "c-1",
    clientName: "Studio Lumen",
    currency: "EUR",
    amount: dec("100.00"),
    issuedOn: d("2026-08-15"),
    dueOn: d("2026-09-01"),
    recognizedOn: null,
    recognizedAmount: null,
    notes: null,
    creditNoteFor: null,
    creditedBy: [],
    payments: [],
    refunds: [],
    writeOffs: [],
    ...overrides,
  };
}

function quoteRecord(overrides: Record<string, unknown> = {}): QuoteRecord {
  return {
    id: "q-1",
    number: "D-2026-0001",
    issueDate: d("2026-09-10"),
    expiryDate: d("2026-10-10"),
    status: "ACCEPTE",
    currency: "EUR",
    clientSnapshot: { name: "Studio Lumen" },
    lines: [
      {
        name: "Prestation",
        description: [],
        quantity: dec("1"),
        unit: "UNIT",
        customUnit: null,
        unitPriceHT: dec("100"),
        vatRate: dec("20"),
        discountKind: "NONE",
        discountValue: dec("0"),
      },
    ],
    ...overrides,
  } as unknown as QuoteRecord;
}

const expense: BusinessExpenseRecord = {
  id: "e-1",
  label: "Logiciel",
  vendor: null,
  kind: "EXPENSE",
  amount: dec("30.00"),
  currency: "EUR",
  frequency: "MONTHLY",
  startDate: d("2026-10-05"),
  endDate: null,
  notes: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  findImportedInvoices.mockResolvedValue([]);
  findCustomers.mockResolvedValue([]);
  listRevenueDocuments.mockResolvedValue([]);
  listQuotes.mockResolvedValue([]);
  listBusinessExpenses.mockResolvedValue([]);
});

describe("loadCashForecastData", () => {
  it("collects outstanding manual and imported invoices, signed quotes, expenses and delay history", async () => {
    listRevenueDocuments.mockResolvedValue([
      // Fully paid late: delay 9 days, not outstanding.
      manualInvoice({
        id: "paid-late",
        payments: [{ id: "pay-1", amount: dec("100"), paidOn: d("2026-09-10") }],
      }),
      // Fully paid early: delay clamped to 0.
      manualInvoice({
        id: "paid-early",
        amount: dec("50"),
        dueOn: d("2026-09-20"),
        payments: [{ id: "pay-2", amount: dec("50"), paidOn: d("2026-09-15") }],
      }),
      // Partially paid: 60 outstanding, not a delay sample.
      manualInvoice({
        id: "partial",
        amount: dec("100"),
        dueOn: d("2026-10-10"),
        payments: [{ id: "pay-3", amount: dec("40"), paidOn: d("2026-09-20") }],
      }),
      // Credit note is not a receivable.
      manualInvoice({ id: "credit-note", kind: "CREDIT_NOTE", amount: dec("20") }),
    ]);
    findImportedInvoices.mockResolvedValue([
      {
        id: "imp-1",
        connectionId: "conn-1",
        externalId: "in_1",
        number: "F-2026-01",
        currency: "eur",
        amountDue: dec("50.00"),
        // 23:30 UTC on the 15th is the 16th in Paris (CEST).
        dueAt: new Date("2026-10-15T23:30:00Z"),
        customerExternalId: "cus_1",
        project: null,
      },
      {
        id: "imp-2",
        connectionId: "conn-1",
        externalId: "in_2",
        number: null,
        currency: "USD",
        amountDue: dec("25.00"),
        dueAt: null,
        customerExternalId: null,
        project: null,
      },
      { id: "imp-3", connectionId: "conn-1", externalId: "in_3", number: "F-3", currency: "EUR", amountDue: dec("0"), dueAt: null, customerExternalId: null, project: null },
    ]);
    findCustomers.mockResolvedValue([
      { connectionId: "conn-1", externalId: "cus_1", name: "Studio Stripe" },
    ]);
    listQuotes.mockResolvedValue([
      quoteRecord(),
      quoteRecord({ id: "q-draft", number: "D-2", status: "BROUILLON" }),
      quoteRecord({ id: "q-refused", number: "D-3", status: "REFUSE" }),
    ]);
    listBusinessExpenses.mockResolvedValue([expense]);

    const data = await loadCashForecastData("ws-1", { asOf: AS_OF, timeZone: "Europe/Paris" });

    expect(findImportedInvoices).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: "ws-1", kind: "INVOICE", status: "OPEN" },
      }),
    );

    expect(data.asOf).toBe(AS_OF);
    expect(data.receivables).toEqual([
      {
        id: "imp-1",
        source: "IMPORTED",
        label: "Facture importée F-2026-01",
        amount: dec("50"),
        currency: "EUR",
        dueDay: d("2026-10-16"),
        clientKey: "customer:conn-1:cus_1",
        clientName: "Studio Stripe",
      },
      {
        id: "partial",
        source: "MANUAL",
        label: "Facture Refonte — Studio Lumen du 2026-08-15",
        amount: dec("60"),
        currency: "EUR",
        dueDay: d("2026-10-10"),
        clientKey: "client:c-1",
        clientName: "Studio Lumen",
      },
      {
        id: "imp-2",
        source: "IMPORTED",
        label: "Facture importée in_2",
        amount: dec("25"),
        currency: "USD",
        dueDay: null,
        clientKey: null,
        clientName: null,
      },
    ]);
    expect(data.historyDelays).toEqual([0, 9]);
    expect(data.signedQuotes).toEqual([
      {
        id: "q-1",
        label: "Devis D-2026-0001 — Studio Lumen",
        amount: dec("120"),
        currency: "EUR",
        issueDay: d("2026-09-10"),
      },
    ]);
    expect(data.businessExpenses).toEqual([expense]);
  });

  it("uses the workspace time zone to turn imported due instants into calendar days", async () => {
    findImportedInvoices.mockResolvedValue([
      {
        id: "imp-1",
        connectionId: "conn-1",
        externalId: "in_1",
        number: null,
        currency: "EUR",
        amountDue: dec("10"),
        dueAt: new Date("2026-10-15T23:30:00Z"),
        customerExternalId: null,
        project: { clientId: "c-9", client: { name: "Projet Client" } },
      },
    ]);

    const paris = await loadCashForecastData("ws-1", { asOf: AS_OF, timeZone: "Europe/Paris" });
    expect(toDateOnlyString(paris.receivables[0].dueDay!)).toBe("2026-10-16");
    expect(paris.receivables[0]).toMatchObject({
      clientKey: "client:c-9",
      clientName: "Projet Client",
    });
    expect(findCustomers).not.toHaveBeenCalled();

    const utc = await loadCashForecastData("ws-1", { asOf: AS_OF, timeZone: "UTC" });
    expect(toDateOnlyString(utc.receivables[0].dueDay!)).toBe("2026-10-15");
  });

  it("returns empty inputs without inventing rows when nothing exists", async () => {
    const data = await loadCashForecastData("ws-empty", { asOf: AS_OF, timeZone: "Europe/Paris" });
    expect(data).toEqual({
      asOf: AS_OF,
      receivables: [],
      signedQuotes: [],
      businessExpenses: [],
      historyDelays: [],
    });
  });
});
