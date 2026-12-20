import { beforeEach, describe, expect, it, vi } from "vitest";

const requireModuleMock = vi.fn();
const revalidatePathMock = vi.fn();
const recordAuditEventSafelyMock = vi.fn();
const createUnbilledDecisionMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));
vi.mock("@/modules/micro-business/unbilled.repository", () => ({
  createUnbilledDecision: (...args: unknown[]) => createUnbilledDecisionMock(...args),
}));

const { recordUnbilledDecisionAction } = await import("./unbilled-actions");

function sessionAs(role: string) {
  return {
    id: "user-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-user-1",
      name: "Entreprise",
      kind: "COMPANY",
      role,
      modules: ["micro-business"],
    },
  };
}

const base = { projectId: "P1", periodMonth: "2026-06" };

beforeEach(() => {
  vi.clearAllMocks();
  requireModuleMock.mockResolvedValue(sessionAs("OWNER"));
  createUnbilledDecisionMock.mockResolvedValue({ status: "created", id: "d-1" });
});

describe("recordUnbilledDecisionAction", () => {
  it("links a manual invoice and audits identifiers only", async () => {
    const result = await recordUnbilledDecisionAction({
      ...base,
      action: "LINK_INVOICE",
      invoiceId: "inv-1",
    });

    expect(result.status).toBe("ok");
    expect(createUnbilledDecisionMock).toHaveBeenCalledWith({
      workspaceId: "ws-user-1",
      projectId: "P1",
      periodMonth: "2026-06",
      action: "LINK_INVOICE",
      invoiceId: "inv-1",
      reason: null,
      createdBy: "user-1",
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "unbilled.link_invoice",
        entityType: "UNBILLED_WORK",
        entityId: "d-1",
        metadata: { projectId: "P1", periodMonth: "2026-06", invoiceId: "inv-1" },
      }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/micro-business/unbilled");
  });

  it("stores a dismissal reason but never puts the reason in the audit trail", async () => {
    const result = await recordUnbilledDecisionAction({
      ...base,
      action: "DISMISS",
      reason: "Déjà facturé sur le devis",
    });

    expect(result.status).toBe("ok");
    expect(createUnbilledDecisionMock.mock.calls[0][0]).toMatchObject({
      action: "DISMISS",
      invoiceId: null,
      reason: "Déjà facturé sur le devis",
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "unbilled.dismiss",
        entityType: "UNBILLED_WORK",
        metadata: { projectId: "P1", periodMonth: "2026-06" },
      }),
    );
    expect(recordAuditEventSafelyMock.mock.calls[0][0].metadata).not.toHaveProperty("reason");
  });

  it("records a draft billing action without creating anything else", async () => {
    const result = await recordUnbilledDecisionAction({ ...base, action: "DRAFT_BILLING" });

    expect(result.status).toBe("ok");
    expect(createUnbilledDecisionMock.mock.calls[0][0]).toMatchObject({
      action: "DRAFT_BILLING",
      invoiceId: null,
      reason: null,
    });
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "unbilled.draft", entityType: "UNBILLED_WORK" }),
    );
  });

  it("refuses a member who may not manage business records", async () => {
    requireModuleMock.mockResolvedValue(sessionAs("MEMBER"));

    const result = await recordUnbilledDecisionAction({ ...base, action: "DRAFT_BILLING" });

    expect(result.status).toBe("error");
    expect(createUnbilledDecisionMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses invalid payloads before reaching the repository", async () => {
    const noReason = await recordUnbilledDecisionAction({ ...base, action: "DISMISS", reason: "  " });
    expect(noReason.status).toBe("invalid");

    const noInvoice = await recordUnbilledDecisionAction({ ...base, action: "LINK_INVOICE" });
    expect(noInvoice.status).toBe("invalid");

    const badMonth = await recordUnbilledDecisionAction({
      ...base,
      periodMonth: "2026-13",
      action: "DRAFT_BILLING",
    });
    expect(badMonth.status).toBe("invalid");

    expect(createUnbilledDecisionMock).not.toHaveBeenCalled();
  });

  it("refuses a foreign project or invoice and writes no audit entry", async () => {
    createUnbilledDecisionMock.mockResolvedValue({ status: "project_not_found" });
    const projectRefused = await recordUnbilledDecisionAction({ ...base, action: "DRAFT_BILLING" });
    expect(projectRefused.status).toBe("invalid");
    expect(projectRefused.status === "invalid" && projectRefused.message).toContain("introuvable");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();

    createUnbilledDecisionMock.mockResolvedValue({ status: "project_not_billable" });
    const notBillable = await recordUnbilledDecisionAction({ ...base, action: "DRAFT_BILLING" });
    expect(notBillable.status).toBe("invalid");
    expect(notBillable.status === "invalid" && notBillable.message).toContain("pas facturable");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();

    createUnbilledDecisionMock.mockResolvedValue({ status: "invoice_not_found" });
    const invoiceRefused = await recordUnbilledDecisionAction({
      ...base,
      action: "LINK_INVOICE",
      invoiceId: "inv-foreign",
    });
    expect(invoiceRefused.status).toBe("invalid");
    expect(invoiceRefused.status === "invalid" && invoiceRefused.message).toContain("même projet");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});
