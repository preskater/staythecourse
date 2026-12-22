import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoanSummary } from "@/modules/loans/domain";

const requireApiAccessMock = vi.fn();
const listLoansForExportMock = vi.fn();
const recordAuditEventMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireApiAccess: (...args: unknown[]) => requireApiAccessMock(...args),
  moduleUnavailableResponse: () =>
    Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } }),
}));
vi.mock("@/modules/budget/repository", () => ({
  listTransactions: vi.fn(),
  listBudgets: vi.fn(),
  listBudgetsInRange: vi.fn(),
  listGoals: vi.fn(),
  readAccountBalance: vi.fn(),
  sumGoalContributions: vi.fn(),
}));
vi.mock("@/modules/real-estate/repository", () => ({ listProperties: vi.fn() }));
vi.mock("@/modules/alerts/repository", () => ({ listAlerts: vi.fn() }));
vi.mock("@/modules/loans/repository", () => ({
  listLoansForExport: (...args: unknown[]) => listLoansForExportMock(...args),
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

const HEADER =
  "libelle,preteur,objet,devise,capital_initial,taux_annuel,duree_mois,date_debut,premiere_echeance,jour_paiement,differe_mois,date_fin,mode_assurance,assurance_mensuelle,taux_assurance,frais_dossier,mensualite_enregistree,assurance_enregistree,solde_releve,solde_au,archive,bien";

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
    startDate: new Date(Date.UTC(2026, 0, 15)),
    firstDueDate: new Date(Date.UTC(2026, 1, 5)),
    paymentDay: 5,
    interestOnlyMonths: 0,
    insuranceMode: "FIXED_MONTHLY",
    insuranceMonthlyAmount: new Decimal("25.00"),
    insuranceRate: null,
    fees: new Decimal("250.00"),
    propertyId: null,
    propertyName: null,
    endDate: new Date(Date.UTC(2031, 0, 5)),
    legacyPropertyLoanId: null,
    recordedPaymentAmount: new Decimal("518.85"),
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

async function bodyOf(response: Response): Promise<string[]> {
  return (await response.text()).replace(/^\uFEFF/, "").split("\r\n");
}

beforeEach(() => {
  requireApiAccessMock.mockReset().mockResolvedValue(OWNER);
  listLoansForExportMock.mockReset().mockResolvedValue([loan()]);
  recordAuditEventMock.mockReset().mockResolvedValue(undefined);
});

describe("GET /api/export/loans", () => {
  it("refuses an unauthenticated request and reads nothing", async () => {
    requireApiAccessMock.mockResolvedValue(
      Response.json({ error: "authentication_required" }, { status: 401 }),
    );

    const response = await GET(new Request("http://test.local/api/export/loans"));

    expect(response.status).toBe(401);
    expect(requireApiAccessMock).toHaveBeenCalledWith("export", "budget");
    expect(listLoansForExportMock).not.toHaveBeenCalled();
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("exports the workspace loans with exact amounts, rates and empty missing figures", async () => {
    const response = await GET(new Request("http://test.local/api/export/loans"));

    expect(response.status).toBe(200);
    expect(listLoansForExportMock).toHaveBeenCalledWith(OWNER.workspace.id, {
      from: undefined,
      to: undefined,
      take: 10_001,
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="prets.csv"',
    );
    expect(response.headers.get("X-Export-Truncated")).toBe("false");

    const lines = await bodyOf(response);
    expect(lines[0]).toBe(HEADER);
    expect(lines[1]).toBe(
      "Prêt travaux,Banque Test,CONSUMER,EUR,25000.00,6.9000,60,2026-01-15,2026-02-05,5,0,2031-01-05,FIXED_MONTHLY,25.00,,250.00,518.85,,,,false,",
    );
  });

  it("leaves missing figures empty rather than zero and exports archived loans", async () => {
    listLoansForExportMock.mockResolvedValue([
      loan({
        id: "loan-2",
        label: "Prêt immobilier",
        lender: null,
        purpose: "MORTGAGE",
        initialPrincipal: new Decimal("200000.00"),
        annualRate: null,
        termMonths: null,
        startDate: null,
        firstDueDate: null,
        paymentDay: null,
        interestOnlyMonths: 3,
        insuranceMode: null,
        insuranceMonthlyAmount: null,
        insuranceRate: new Decimal("0.3600"),
        fees: null,
        recordedPaymentAmount: null,
        recordedInsuranceAmount: null,
        outstandingBalance: new Decimal("120000.50"),
        balanceAsOf: new Date(Date.UTC(2026, 9, 31)),
        archived: true,
        propertyName: "Appartement Test",
        endDate: null,
      }),
    ]);

    const lines = await bodyOf(
      await GET(new Request("http://test.local/api/export/loans")),
    );

    expect(lines[1]).toBe(
      "Prêt immobilier,,MORTGAGE,EUR,200000.00,,,,,,3,,,,0.3600,,,,120000.50,2026-10-31,true,Appartement Test",
    );
  });

  it("windows loans by start date with an exclusive UTC end and names the range", async () => {
    const response = await GET(
      new Request("http://test.local/api/export/loans?from=2026-01-01&to=2026-12-31"),
    );

    expect(listLoansForExportMock).toHaveBeenCalledWith(OWNER.workspace.id, {
      from: new Date(Date.UTC(2026, 0, 1)),
      to: new Date(Date.UTC(2027, 0, 1)),
      take: 10_001,
    });
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="prets-2026-01-01_2026-12-31.csv"',
    );
    expect(recordAuditEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "export.loans",
        metadata: expect.objectContaining({
          entity: "loans",
          scope: "range",
          from: "2026-01-01",
          to: "2026-12-31",
        }),
      }),
    );
  });

  it("answers a malformed filter with 400 before reading", async () => {
    const response = await GET(
      new Request("http://test.local/api/export/loans?from=2026-13-01"),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_export_filter",
      parameter: "from",
      code: "invalid_date",
    });
    expect(listLoansForExportMock).not.toHaveBeenCalled();
  });

  it("escapes separators, quotes and formula-shaped labels", async () => {
    listLoansForExportMock.mockResolvedValue([
      loan({
        label: '=SUM(A1), "test"',
        lender: 'Banque "Test", Nord',
      }),
    ]);

    const lines = await bodyOf(
      await GET(new Request("http://test.local/api/export/loans")),
    );

    expect(lines[1]).toMatch(/^"'=SUM\(A1\), ""test""","Banque ""Test"", Nord",/);
  });

  it("marks a capped file as truncated and never writes the extra row", async () => {
    listLoansForExportMock.mockResolvedValue(
      Array.from({ length: 10_001 }, (_, index) => loan({ id: `loan-${index}` })),
    );

    const response = await GET(new Request("http://test.local/api/export/loans"));
    const lines = await bodyOf(response);

    expect(lines).toHaveLength(1 + 10_000);
    expect(response.headers.get("X-Export-Truncated")).toBe("true");
    expect(recordAuditEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ rows: 10_000, truncated: true }),
      }),
    );
  });

  it("writes a header line even without any loan", async () => {
    listLoansForExportMock.mockResolvedValue([]);

    const lines = await bodyOf(
      await GET(new Request("http://test.local/api/export/loans")),
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(HEADER);
  });

  it("records counts and scope only in the audit trail", async () => {
    await GET(new Request("http://test.local/api/export/loans"));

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
      entity: "loans",
      scope: "all",
      rows: 1,
      truncated: false,
    });
    expect(JSON.stringify(metadata)).not.toMatch(/25000|Prêt travaux|Banque/);
  });

  it("withholds the file when the audit entry cannot be written", async () => {
    recordAuditEventMock.mockRejectedValue(new Error("database down"));

    const response = await GET(new Request("http://test.local/api/export/loans"));

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.json()).toEqual({ error: "audit_unavailable" });
  });
});
