import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoanSummary } from "@/modules/loans/domain";

const requireApiAccessMock = vi.fn();
const findLoanMock = vi.fn();
const recordAuditEventMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireApiAccess: (...args: unknown[]) => requireApiAccessMock(...args),
  moduleUnavailableResponse: () =>
    Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } }),
}));
vi.mock("@/modules/loans/repository", () => ({
  findLoan: (...args: unknown[]) => findLoanMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEvent: (...args: unknown[]) => recordAuditEventMock(...args),
}));

const { GET } = await import("./route");

const OWNER = {
  id: "owner-1",
  email: "owner@example.test",
  name: null,
  workspace: { id: "ws-owner-1", role: "OWNER", modules: ["budget", "real-estate"] },
};

function loan(overrides: Partial<LoanSummary> = {}): LoanSummary {
  return {
    id: "loan-1",
    label: "Prêt travaux",
    lender: "Banque Test",
    notes: null,
    purpose: "CONSUMER",
    currency: "EUR",
    initialPrincipal: new Decimal("25000.00"),
    annualRate: new Decimal("6.9000"),
    termMonths: 60,
    startDate: new Date(Date.UTC(2026, 0, 1)),
    firstDueDate: new Date(Date.UTC(2026, 0, 5)),
    paymentDay: 5,
    interestOnlyMonths: 0,
    insuranceMode: "FIXED_MONTHLY",
    insuranceMonthlyAmount: new Decimal("25.00"),
    insuranceRate: null,
    fees: new Decimal("250.00"),
    propertyId: null,
    propertyName: null,
    endDate: null,
    legacyPropertyLoanId: null,
    recordedPaymentAmount: null,
    recordedInsuranceAmount: null,
    outstandingBalance: null,
    balanceAsOf: null,
    archived: false,
    archivedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
    ...overrides,
  };
}

const CONTEXT = { params: Promise.resolve({ id: "loan-1" }) };

async function bodyOf(response: Response): Promise<string[]> {
  return (await response.text()).replace(/^\uFEFF/, "").split("\r\n");
}

beforeEach(() => {
  requireApiAccessMock.mockReset().mockResolvedValue(OWNER);
  findLoanMock.mockReset().mockResolvedValue(loan());
  recordAuditEventMock.mockReset().mockResolvedValue(undefined);
});

describe("GET /api/export/loans/[id]", () => {
  it("refuses an unauthenticated request and reads nothing", async () => {
    requireApiAccessMock.mockResolvedValue(
      Response.json({ error: "authentication_required" }, { status: 401 }),
    );

    const response = await GET(
      new Request("http://test.local/api/export/loans/loan-1"),
      CONTEXT,
    );

    expect(response.status).toBe(401);
    expect(requireApiAccessMock).toHaveBeenCalledWith("export", "budget");
    expect(findLoanMock).not.toHaveBeenCalled();
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("answers 404 for a foreign or unknown loan, scoped to the session workspace", async () => {
    findLoanMock.mockResolvedValue(null);

    const response = await GET(
      new Request("http://test.local/api/export/loans/loan-1"),
      CONTEXT,
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(findLoanMock).toHaveBeenCalledWith(OWNER.workspace.id, "loan-1");
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("exports the schedule with a fixed filename, in cents, and audits counts only", async () => {
    const response = await GET(
      new Request("http://test.local/api/export/loans/loan-1"),
      CONTEXT,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="echeancier-pret.csv"',
    );
    expect(response.headers.get("X-Export-Truncated")).toBe("false");

    const lines = await bodyOf(response);
    expect(lines).toHaveLength(1 + 60 + 1);
    expect(lines[0]).toBe(
      "periode,date_echeance,solde_initial,interets,capital,assurance,echeance,solde_final,frais_dossier,cout_total,mensualite,taeg",
    );
    expect(lines[1]).toBe(
      "1,2026-01-05,25000.00,143.75,350.10,25.00,518.85,24649.90,,,,",
    );
    expect(lines[61]).toBe(
      "TOTAL,,,4631.10,25000.00,1500.00,31131.10,,250.00,6381.10,493.85,9.8396",
    );

    expect(recordAuditEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: OWNER.workspace.id,
        actorId: OWNER.id,
        action: "export.loans",
        entityType: "EXPORT",
        outcome: "SUCCESS",
      }),
    );
    const metadata = recordAuditEventMock.mock.calls[0][0].metadata;
    expect(metadata).toEqual({
      entity: "loan_schedule",
      loanId: "loan-1",
      rows: 60,
      truncated: false,
    });
    expect(JSON.stringify(metadata)).not.toMatch(/25000|518\.85|Banque/);
  });

  it("answers 422 with the missing fields when the loan has no usable terms", async () => {
    findLoanMock.mockResolvedValue(loan({ annualRate: null }));

    const response = await GET(
      new Request("http://test.local/api/export/loans/loan-1"),
      CONTEXT,
    );

    expect(response.status).toBe(422);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.json()).toEqual({
      error: "schedule_unavailable",
      missing: ["taux annuel"],
    });
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("answers 422 with the engine reason when the stored terms are invalid", async () => {
    findLoanMock.mockResolvedValue(loan({ termMonths: 0 }));

    const response = await GET(
      new Request("http://test.local/api/export/loans/loan-1"),
      CONTEXT,
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "schedule_unavailable",
      missing: [],
      message: "La durée doit être un nombre entier de mois compris entre 1 et 600.",
    });
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("leaves fees, total cost and TAEG empty when the loan has no recorded fees", async () => {
    findLoanMock.mockResolvedValue(loan({ fees: null }));

    const response = await GET(
      new Request("http://test.local/api/export/loans/loan-1"),
      CONTEXT,
    );

    expect(response.status).toBe(200);
    const lines = await bodyOf(response);
    expect(lines[1]).toBe(
      "1,2026-01-05,25000.00,143.75,350.10,25.00,518.85,24649.90,,,,",
    );
    expect(lines[61]).toBe(
      "TOTAL,,,4631.10,25000.00,1500.00,31131.10,,,,493.85,",
    );
  });

  it("withholds the file when the audit entry cannot be written", async () => {
    recordAuditEventMock.mockRejectedValue(new Error("database down"));

    const response = await GET(
      new Request("http://test.local/api/export/loans/loan-1"),
      CONTEXT,
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.json()).toEqual({ error: "audit_unavailable" });
  });
});
