import { beforeEach, describe, expect, it, vi } from "vitest";

const requireApiAccessMock = vi.fn();
const recordAuditEventMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireApiAccess: (...args: unknown[]) => requireApiAccessMock(...args),
  moduleUnavailableResponse: () =>
    Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } }),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEvent: (...args: unknown[]) => recordAuditEventMock(...args),
}));

const { POST } = await import("./route");

const OWNER = {
  id: "owner-1",
  email: "owner@example.test",
  name: null,
  workspace: { id: "ws-owner-1", role: "OWNER", modules: ["budget", "real-estate"] },
};

/** Same payload shape as the simulation form. Fictitious values only. */
const VALID = {
  initialPrincipal: "200 000,00",
  currency: "EUR",
  annualRate: "3,45 %",
  termValue: "240",
  termUnit: "MONTHS",
  firstDueMonth: "2026-02",
  paymentDay: "5",
  interestOnlyMonths: "0",
  insuranceMode: "NONE",
  insuranceMonthlyAmount: "",
  insuranceRate: "",
  fees: "0",
  lender: "Banque Test",
  purpose: "MORTGAGE",
  propertyId: "",
};

function post(body: string, contentType = "application/json"): Request {
  return new Request("http://test.local/api/export/loans/simulate", {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
}

async function bodyOf(response: Response): Promise<string[]> {
  return (await response.text()).replace(/^\uFEFF/, "").split("\r\n");
}

beforeEach(() => {
  requireApiAccessMock.mockReset().mockResolvedValue(OWNER);
  recordAuditEventMock.mockReset().mockResolvedValue(undefined);
});

describe("POST /api/export/loans/simulate", () => {
  it("refuses an unauthenticated request and writes nothing", async () => {
    requireApiAccessMock.mockResolvedValue(
      Response.json({ error: "authentication_required" }, { status: 401 }),
    );

    const response = await POST(post(JSON.stringify(VALID)));

    expect(response.status).toBe(401);
    expect(requireApiAccessMock).toHaveBeenCalledWith("export", "budget");
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("exports the recomputed schedule with a fixed filename and audits counts only", async () => {
    const response = await POST(post(JSON.stringify(VALID)));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="simulation-pret.csv"',
    );
    expect(response.headers.get("X-Export-Truncated")).toBe("false");

    const lines = await bodyOf(response);
    expect(lines).toHaveLength(1 + 240 + 1);
    expect(lines[0]).toBe(
      "periode,date_echeance,solde_initial,interets,capital,assurance,echeance,solde_final,frais_dossier,cout_total,mensualite,taeg",
    );
    expect(lines[1]).toMatch(/^1,2026-02-05,200000\.00,/);
    expect(lines[241]).toBe(
      "TOTAL,,,77148.73,200000.00,0.00,277148.73,,0.00,77148.73,1154.79,3.5051",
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
      entity: "loan_simulation",
      rows: 240,
      truncated: false,
    });
    expect(JSON.stringify(metadata)).not.toMatch(/200000|Banque|3\.45/);
  });

  it("accepts application/json with a charset parameter", async () => {
    const response = await POST(
      post(JSON.stringify(VALID), "application/json; charset=utf-8"),
    );

    expect(response.status).toBe(200);
  });

  it("refuses a body that is not application/json", async () => {
    for (const contentType of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "application/jsonp",
      "",
    ]) {
      const response = await POST(post(JSON.stringify(VALID), contentType));

      expect(response.status).toBe(415);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "unsupported_media_type" });
    }
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("refuses a body that is not valid UTF-8 with 400", async () => {
    const response = await POST(
      new Request("http://test.local/api/export/loans/simulate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new Uint8Array([0xff, 0xfe]),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_body" });
  });

  it("refuses invalid JSON with 400", async () => {
    const response = await POST(post("{not json"));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_json" });
  });

  it("refuses an invalid simulation with 400 and field errors, writing nothing", async () => {
    const response = await POST(
      post(JSON.stringify({ ...VALID, initialPrincipal: "abc", termValue: "0" })),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.error).toBe("invalid_simulation");
    expect(body.fieldErrors).toHaveProperty("initialPrincipal");
    expect(body.fieldErrors).toHaveProperty("termValue");
    expect(JSON.stringify(body)).not.toContain("200 000");
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("refuses an oversized body with 413 before parsing", async () => {
    const response = await POST(post(`{"padding":"${"x".repeat(20_000)}"}`));

    expect(response.status).toBe(413);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "payload_too_large" });
  });

  it("handles a zero-rate simulation without inventing interest", async () => {
    const response = await POST(
      post(
        JSON.stringify({
          ...VALID,
          initialPrincipal: "1200,00",
          annualRate: "0",
          termValue: "12",
        }),
      ),
    );

    expect(response.status).toBe(200);
    const lines = await bodyOf(response);
    expect(lines[1]).toBe(
      "1,2026-02-05,1200.00,0.00,100.00,0.00,100.00,1100.00,,,,",
    );
    expect(lines[13]).toBe(
      "TOTAL,,,0.00,1200.00,0.00,1200.00,,0.00,0.00,100.00,0.0000",
    );
  });

  it("withholds the file when the audit entry cannot be written", async () => {
    recordAuditEventMock.mockRejectedValue(new Error("database down"));

    const response = await POST(post(JSON.stringify(VALID)));

    expect(response.status).toBe(500);
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.json()).toEqual({ error: "audit_unavailable" });
  });
});
