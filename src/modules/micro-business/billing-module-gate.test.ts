import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingImportInput } from "./billing-import";

const availabilityMock = vi.fn();
const auditMock = vi.fn();

vi.mock("@/modules/catalog/repository", () => ({
  readWorkspaceModuleAvailability: (...args: unknown[]) => availabilityMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/db", () => ({
  getPrisma: () => {
    throw new Error("database must not be touched when the module is unavailable");
  },
}));

const { importStripeBilling } = await import("./billing-import");

const input: BillingImportInput = {
  workspaceId: "ws-1",
  actorId: null,
  connectionId: "conn-1",
  token: "fictitious-key",
  instanceUrl: "",
  start: new Date("2026-12-01T00:00:00Z"),
  end: new Date("2026-12-31T00:00:00Z"),
};

describe("billing import module gate (M19-07)", () => {
  beforeEach(() => {
    availabilityMock.mockReset();
    auditMock.mockReset();
  });

  it.each(["MODULE_DISABLED", "NOT_ENTITLED"] as const)(
    "skips Stripe import when micro-business is %s without provider calls or writes",
    async (reason) => {
      availabilityMock.mockResolvedValue(reason);
      const adapter = {
        listCustomers: vi.fn(),
        listInvoices: vi.fn(),
        listPayments: vi.fn(),
        listRefunds: vi.fn(),
      };
      const windowTotals = vi.fn();
      const now = vi.fn();

      const result = await importStripeBilling(input, {
        adapter: adapter as never,
        windowTotals,
        now,
      });

      expect(result).toEqual({
        customers: { imported: 0, nextCursor: null, stoppedBy: null },
        invoices: { imported: 0, nextCursor: null, stoppedBy: null },
        payments: { imported: 0, nextCursor: null, stoppedBy: null },
        refunds: { imported: 0, nextCursor: null, stoppedBy: null },
        matched: { metadataMatched: 0, parentMatched: 0 },
        reconciliation: { status: "INCOMPLETE", currencies: [] },
        skippedReason: reason,
      });
      expect(availabilityMock).toHaveBeenCalledWith("ws-1", "micro-business");
      expect(adapter.listCustomers).not.toHaveBeenCalled();
      expect(adapter.listInvoices).not.toHaveBeenCalled();
      expect(adapter.listPayments).not.toHaveBeenCalled();
      expect(adapter.listRefunds).not.toHaveBeenCalled();
      expect(windowTotals).not.toHaveBeenCalled();
      expect(now).not.toHaveBeenCalled();
      expect(auditMock).not.toHaveBeenCalled();
    },
  );
});
