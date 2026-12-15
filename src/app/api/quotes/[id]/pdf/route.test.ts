import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { QuoteRecord } from "@/modules/micro-business/quotes";

const requireApiAccessMock = vi.fn();
const findQuoteMock = vi.fn();
const renderQuotePdfMock = vi.fn();
const auditMock = vi.fn();
const auditSafeMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireApiAccess: (...args: unknown[]) => requireApiAccessMock(...args),
  forbiddenResponse: () =>
    Response.json({ error: "forbidden" }, { status: 403, headers: { "Cache-Control": "no-store" } }),
}));
vi.mock("@/modules/micro-business/repository", () => ({
  findQuote: (...args: unknown[]) => findQuoteMock(...args),
}));
vi.mock("@/modules/micro-business/quote-pdf", () => ({
  renderQuotePdf: (...args: unknown[]) => renderQuotePdfMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEvent: (...args: unknown[]) => auditMock(...args),
  recordAuditEventSafely: (...args: unknown[]) => auditSafeMock(...args),
}));

const { GET } = await import("./route");

const user = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: { id: "ws-1", name: "Personnel", kind: "PERSONAL", role: "OWNER", modules: ["micro-business"] },
};

const quote: QuoteRecord = {
  id: "quote-1",
  clientId: "client-1",
  number: "D-2026-0921",
  issueDate: parseDateOnly("2026-09-15"),
  expiryDate: parseDateOnly("2026-10-15"),
  saleType: "SERVICE_PROVISION",
  status: "ENVOYE",
  currency: "EUR",
  sellerSnapshot: {
    name: "Société Fictive",
    legalForm: null,
    shareCapital: null,
    siren: null,
    vatNumber: null,
    email: null,
    phone: null,
    addressLine1: null,
    addressLine2: null,
    postalCode: null,
    city: null,
    country: "France",
    logoDataUrl: null,
    bankName: null,
    iban: null,
    bic: null,
  },
  clientSnapshot: {
    name: "Client fictif",
    contactName: null,
    legalId: null,
    addressLine1: null,
    addressLine2: null,
    postalCode: null,
    city: null,
    country: "France",
    email: null,
    vatNumber: null,
  },
  specialMention: null,
  latePenalties: null,
  recoveryFee: new Decimal(40),
  discountText: null,
  paymentMethod: "BANK_TRANSFER",
  paymentAccountId: null,
  paymentAccount: null,
  lines: [
    {
      name: "Prestation",
      description: ["Un"],
      quantity: new Decimal(1),
      unit: "UNIT",
      customUnit: null,
      unitPriceHT: new Decimal(100),
      vatRate: new Decimal(0),
      discountKind: "NONE",
      discountValue: new Decimal(0),
    },
  ],
};

const context = { params: Promise.resolve({ id: "quote-1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  requireApiAccessMock.mockResolvedValue(user);
  findQuoteMock.mockResolvedValue(quote);
  renderQuotePdfMock.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
  auditMock.mockResolvedValue(undefined);
  auditSafeMock.mockResolvedValue(undefined);
});

describe("GET /api/quotes/:id/pdf", () => {
  it("returns the guard's response untouched", async () => {
    const refused = Response.json({ error: "authentication_required" }, { status: 401 });
    requireApiAccessMock.mockResolvedValue(refused);

    const response = await GET(new Request("http://localhost/api/quotes/quote-1/pdf"), context);

    expect(response).toBe(refused);
    expect(findQuoteMock).not.toHaveBeenCalled();
  });

  it("answers 404 for a quote outside the workspace", async () => {
    findQuoteMock.mockResolvedValue(null);

    const response = await GET(new Request("http://localhost/api/quotes/quote-1/pdf"), context);

    expect(response.status).toBe(404);
    expect(findQuoteMock).toHaveBeenCalledWith("ws-1", "quote-1");
  });

  it("streams the PDF after auditing it", async () => {
    const response = await GET(new Request("http://localhost/api/quotes/quote-1/pdf"), context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain("Devis-D-2026-0921.pdf");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.pdf", entityId: "quote-1", outcome: "SUCCESS" }),
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([37, 80, 68, 70]),
    );
  });

  it("withholds the file when the audit cannot be written", async () => {
    auditMock.mockRejectedValueOnce(new Error("audit down"));

    const response = await GET(new Request("http://localhost/api/quotes/quote-1/pdf"), context);

    expect(response.status).toBe(500);
  });

  it("reports a render failure and records the failed delivery", async () => {
    renderQuotePdfMock.mockRejectedValueOnce(new Error("chromium missing"));

    const response = await GET(new Request("http://localhost/api/quotes/quote-1/pdf"), context);

    expect(response.status).toBe(500);
    expect(auditSafeMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.pdf", outcome: "FAILED" }),
    );
  });
});
