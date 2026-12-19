import { beforeEach, describe, expect, it, vi } from "vitest";

const requireModuleMock = vi.fn();
const revalidatePathMock = vi.fn();
const auditMock = vi.fn();
const confirmMock = vi.fn();
const dismissMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/modules/micro-business/billing-matching.repository", () => ({
  confirmBillingSuggestion: (...args: unknown[]) => confirmMock(...args),
  dismissBillingSuggestion: (...args: unknown[]) => dismissMock(...args),
}));

const { confirmBillingSuggestionAction, dismissBillingSuggestionAction } = await import(
  "./matching-actions"
);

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

const values = { invoiceId: "invoice-1", projectId: "project-1" };

beforeEach(() => {
  vi.clearAllMocks();
  requireModuleMock.mockResolvedValue(sessionAs("OWNER"));
  confirmMock.mockResolvedValue({ status: "confirmed" });
  dismissMock.mockResolvedValue({ status: "dismissed" });
});

describe("matching actions guard", () => {
  it("requires the micro-business write permission and a manager role", async () => {
    requireModuleMock.mockResolvedValue(sessionAs("MEMBER"));
    const result = await confirmBillingSuggestionAction(values);
    expect(result.status).toBe("error");
    expect(requireModuleMock).toHaveBeenCalledWith("micro-business", "write");
    expect(confirmMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("validates both identifiers before calling the repository", async () => {
    expect((await confirmBillingSuggestionAction({ invoiceId: "", projectId: "p" })).status).toBe("invalid");
    expect((await dismissBillingSuggestionAction({ invoiceId: "i", projectId: "" })).status).toBe("invalid");
    expect(confirmMock).not.toHaveBeenCalled();
    expect(dismissMock).not.toHaveBeenCalled();
  });
});

describe("confirmBillingSuggestionAction", () => {
  it("confirms in the session workspace, audits and revalidates", async () => {
    const result = await confirmBillingSuggestionAction({ ...values, workspaceId: "ws-forged" });
    expect(result).toEqual({ status: "ok", message: "Facture rattachée au projet." });
    expect(confirmMock).toHaveBeenCalledWith("ws-user-1", "user-1", values);
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-user-1",
      actorId: "user-1",
      action: "billing_match.confirm",
      entityType: "BILLING_INVOICE",
      entityId: "invoice-1",
      outcome: "SUCCESS",
      metadata: { projectId: "project-1" },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/micro-business/matching");
  });

  it.each([
    ["not_found", "invoiceId"],
    ["already_matched", "invoiceId"],
    ["not_suggested", "projectId"],
  ] as const)("refuses %s without auditing", async (status, field) => {
    confirmMock.mockResolvedValue({ status });
    const result = await confirmBillingSuggestionAction(values);
    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.fieldErrors).toHaveProperty(field);
    expect(auditMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("reports an unexpected repository error without auditing", async () => {
    confirmMock.mockRejectedValue(new Error("db down"));
    const result = await confirmBillingSuggestionAction(values);
    expect(result.status).toBe("error");
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("dismissBillingSuggestionAction", () => {
  it("dismisses in the session workspace, audits and revalidates", async () => {
    const result = await dismissBillingSuggestionAction(values);
    expect(result).toEqual({ status: "ok", message: "Suggestion écartée." });
    expect(dismissMock).toHaveBeenCalledWith("ws-user-1", "user-1", values);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "billing_match.dismiss",
        entityType: "BILLING_INVOICE",
        entityId: "invoice-1",
        metadata: { projectId: "project-1" },
      }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/micro-business/matching");
  });

  it("refuses a stale suggestion without auditing", async () => {
    dismissMock.mockResolvedValue({ status: "not_suggested" });
    const result = await dismissBillingSuggestionAction(values);
    expect(result.status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
  });
});
