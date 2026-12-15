import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { demoBusinessTransfer } from "@/modules/micro-business/demo";
import type { SellerSettingRecord } from "@/modules/micro-business/seller-settings";

const requireApiAccessMock = vi.fn();
const canManageMock = vi.fn();
const getSellerSettingMock = vi.fn();
const listClientsMock = vi.fn();
const listQuotesMock = vi.fn();
const listPaymentAccountsMock = vi.fn();
const importMock = vi.fn();
const auditMock = vi.fn();
const auditSafeMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireApiAccess: (...args: unknown[]) => requireApiAccessMock(...args),
  forbiddenResponse: () =>
    Response.json({ error: "forbidden" }, { status: 403, headers: { "Cache-Control": "no-store" } }),
}));
vi.mock("@/modules/identity/workspace", () => ({
  canManageBusinessRecords: (...args: unknown[]) => canManageMock(...args),
}));
vi.mock("@/modules/micro-business/repository", () => ({
  getSellerSetting: (...args: unknown[]) => getSellerSettingMock(...args),
  listClients: (...args: unknown[]) => listClientsMock(...args),
  listQuotes: (...args: unknown[]) => listQuotesMock(...args),
  listPaymentAccounts: (...args: unknown[]) => listPaymentAccountsMock(...args),
  importBusinessTransfer: (...args: unknown[]) => importMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEvent: (...args: unknown[]) => auditMock(...args),
  recordAuditEventSafely: (...args: unknown[]) => auditSafeMock(...args),
}));

const { GET, POST } = await import("./route");

const user = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: { id: "ws-1", name: "Personnel", kind: "PERSONAL", role: "OWNER", modules: ["micro-business"] },
};

const seller: SellerSettingRecord = {
  workspaceId: "ws-1",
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
  defaultPaymentMethod: "BANK_TRANSFER",
  defaultPaymentAccountId: null,
  defaultSpecialMention: null,
  defaultLatePenalties: null,
  defaultRecoveryFee: new Decimal(40),
  defaultDiscountText: null,
  numberPrefix: "D",
  numberPattern: "{PREFIX}-{YYYY}-{SEQ:4}",
  counter: 1,
  counterYear: 2026,
  resetYearly: true,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  requireApiAccessMock.mockResolvedValue(user);
  canManageMock.mockReturnValue(true);
  getSellerSettingMock.mockResolvedValue(seller);
  listClientsMock.mockResolvedValue([]);
  listQuotesMock.mockResolvedValue([]);
  listPaymentAccountsMock.mockResolvedValue([]);
  importMock.mockResolvedValue({
    clientsCreated: 1,
    clientsUpdated: 0,
    quotesCreated: 1,
    quotesSkipped: 0,
  });
  auditMock.mockResolvedValue(undefined);
  auditSafeMock.mockResolvedValue(undefined);
});

describe("GET /api/quotes/data", () => {
  it("refuses the backup when read-financial is denied, before any read", async () => {
    requireApiAccessMock.mockResolvedValue({
      ...user,
      workspace: {
        ...user.workspace,
        role: "MEMBER",
        permissionOverrides: [{ permission: "read-financial", effect: "DENY" }],
      },
    });

    const response = await GET();

    expect(response.status).toBe(403);
    expect(getSellerSettingMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("returns the guard's response untouched", async () => {
    const refused = Response.json({ error: "forbidden" }, { status: 403 });
    requireApiAccessMock.mockResolvedValue(refused);

    expect(await GET()).toBe(refused);
  });

  it("refuses an export when the seller settings do not exist", async () => {
    getSellerSettingMock.mockResolvedValue(null);

    const response = await GET();

    expect(response.status).toBe(400);
  });

  it("exports a versioned JSON file and audits it", async () => {
    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("devis-export-");
    expect(body.version).toBe(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.export" }),
    );
  });
});

describe("POST /api/quotes/data", () => {
  function request(body: string): Request {
    return new Request("http://localhost/api/quotes/data", { method: "POST", body });
  }

  it("refuses a non-manager even with the write permission", async () => {
    canManageMock.mockReturnValue(false);

    const response = await POST(request(JSON.stringify(demoBusinessTransfer())));

    expect(response.status).toBe(403);
    expect(importMock).not.toHaveBeenCalled();
  });

  it("refuses invalid JSON and an invalid payload", async () => {
    expect((await POST(request("{"))).status).toBe(400);

    const invalid = { ...demoBusinessTransfer(), version: 2 };
    expect((await POST(request(JSON.stringify(invalid)))).status).toBe(400);
    expect(importMock).not.toHaveBeenCalled();
  });

  it("imports a valid file and returns the counts", async () => {
    const response = await POST(request(JSON.stringify(demoBusinessTransfer())));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      clientsCreated: 1,
      clientsUpdated: 0,
      quotesCreated: 1,
      quotesSkipped: 0,
    });
    expect(importMock).toHaveBeenCalledWith("ws-1", expect.objectContaining({ version: 1 }));
    expect(auditSafeMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.import", outcome: "SUCCESS" }),
    );
  });

  it("reports a failed import and records it", async () => {
    importMock.mockRejectedValueOnce(new Error("constraint"));

    const response = await POST(request(JSON.stringify(demoBusinessTransfer())));

    expect(response.status).toBe(500);
    expect(auditSafeMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "quote.import", outcome: "FAILED" }),
    );
  });
});
