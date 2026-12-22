import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const requireModuleMock = vi.fn();
const findLoanMock = vi.fn();
const createLoanMock = vi.fn();
const updateLoanMock = vi.fn();
const setLoanArchivedMock = vi.fn();
const findLoanPaymentMock = vi.fn();
const createLoanPaymentMock = vi.fn();
const deleteLoanPaymentMock = vi.fn();
const listLoansMock = vi.fn();
const listAffordabilityTransactionsMock = vi.fn();
const findTransactionMock = vi.fn();
const findPropertyMock = vi.fn();
const revalidatePathMock = vi.fn();
const recordAuditEventSafelyMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("@/modules/loans/repository", () => ({
  findLoan: (...args: unknown[]) => findLoanMock(...args),
  createLoan: (...args: unknown[]) => createLoanMock(...args),
  updateLoan: (...args: unknown[]) => updateLoanMock(...args),
  setLoanArchived: (...args: unknown[]) => setLoanArchivedMock(...args),
  findLoanPayment: (...args: unknown[]) => findLoanPaymentMock(...args),
  createLoanPayment: (...args: unknown[]) => createLoanPaymentMock(...args),
  deleteLoanPayment: (...args: unknown[]) => deleteLoanPaymentMock(...args),
  listLoans: (...args: unknown[]) => listLoansMock(...args),
  listSelectableLoans: vi.fn(),
  listLoanPayments: vi.fn(),
  listWorkspaceLoanPayments: vi.fn(),
  listLoanPaymentCandidates: vi.fn(),
  listAffordabilityTransactions: (...args: unknown[]) =>
    listAffordabilityTransactionsMock(...args),
}));
vi.mock("@/modules/budget/repository", () => ({
  findTransaction: (...args: unknown[]) => findTransactionMock(...args),
}));
vi.mock("@/modules/real-estate/repository", () => ({
  findProperty: (...args: unknown[]) => findPropertyMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const {
  archiveLoanAction,
  createLoanAction,
  linkLoanPaymentAction,
  restoreLoanAction,
  simulateLoanAction,
  unlinkLoanPaymentAction,
  updateLoanAction,
} = await import("./actions");

/** A fictitious session; the workspace and its modules always come from here. */
function session(modules: string[] = ["budget", "real-estate"]) {
  return {
    id: "user-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-1",
      name: "Personnel",
      kind: "PERSONAL",
      role: "OWNER",
      modules,
    },
  };
}

/** Fictitious loan values only, exactly as the client form submits them. */
const VALID = {
  label: "Prêt auto de test",
  lender: "Banque de test",
  notes: "",
  purpose: "VEHICLE",
  currency: "EUR",
  initialPrincipal: "25 000,00",
  annualRate: "3,45 %",
  termMonths: "60",
  startDate: "2026-01-01",
  firstDueDate: "2026-02-05",
  paymentDay: "",
  interestOnlyMonths: "0",
  insuranceMode: "FIXED_MONTHLY",
  insuranceMonthlyAmount: "25,00",
  insuranceRate: "",
  fees: "250,00",
  propertyId: "",
  outstandingBalance: "20 000,00",
  balanceAsOf: "2026-10-01",
};

beforeEach(() => {
  vi.clearAllMocks();
  requireModuleMock.mockResolvedValue(session());
  createLoanMock.mockResolvedValue({ id: "loan-1" });
  updateLoanMock.mockResolvedValue(true);
  setLoanArchivedMock.mockResolvedValue(true);
  findPropertyMock.mockResolvedValue({ id: "property-1", name: "Bien de test" });
  findLoanMock.mockResolvedValue({ id: "loan-1", propertyId: null });
  listLoansMock.mockResolvedValue([]);
  listAffordabilityTransactionsMock.mockResolvedValue([]);
});

describe("createLoanAction", () => {
  it("writes an exact loan for the session's workspace and audits codes only", async () => {
    const result = await createLoanAction(VALID);

    expect(result.status).toBe("ok");
    expect(createLoanMock).toHaveBeenCalledTimes(1);

    const input = createLoanMock.mock.calls[0][0] as Record<string, unknown> & {
      initialPrincipal: { toFixed: (digits: number) => string };
      annualRate: { toFixed: (digits: number) => string };
      insuranceMonthlyAmount: { toFixed: (digits: number) => string };
    };

    expect(input).toMatchObject({
      workspaceId: "ws-1",
      userId: "user-1",
      purpose: "VEHICLE",
      currency: "EUR",
      paymentDay: 5,
      propertyId: null,
      insuranceMode: "FIXED_MONTHLY",
      insuranceRate: null,
    });
    expect(input.initialPrincipal.toFixed(2)).toBe("25000.00");
    expect(input.annualRate.toFixed(4)).toBe("3.4500");
    expect(input.insuranceMonthlyAmount.toFixed(2)).toBe("25.00");

    const audit = recordAuditEventSafelyMock.mock.calls[0][0] as {
      action: string;
      entityType: string;
      entityId: string;
      metadata: Record<string, unknown>;
    };
    expect(audit).toMatchObject({
      action: "loan.create",
      entityType: "LOAN",
      entityId: "loan-1",
    });
    expect(audit.metadata).toEqual({
      currency: "EUR",
      insuranceMode: "FIXED_MONTHLY",
    });
    expect(JSON.stringify(audit.metadata)).not.toMatch(
      /25000|3\.45|VEHICLE|Banque|Prêt auto|notes/i,
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
  });

  it("refuses an invalid payload before any lookup or write", async () => {
    const result = await createLoanAction({ ...VALID, initialPrincipal: "-5" });

    expect(result.status).toBe("invalid");
    expect(createLoanMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("checks the session before touching anything", async () => {
    requireModuleMock.mockRejectedValue(new Error("redirect:/login"));

    await expect(createLoanAction(VALID)).rejects.toThrow("redirect:/login");
    expect(createLoanMock).not.toHaveBeenCalled();
  });

  it("is refused without the budget entitlement", async () => {
    requireModuleMock.mockRejectedValue(new Error("not-found"));

    await expect(createLoanAction(VALID)).rejects.toThrow("not-found");
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write");
    expect(createLoanMock).not.toHaveBeenCalled();
  });

  it("refuses to link a property when the real-estate module is inactive", async () => {
    requireModuleMock.mockResolvedValue(session(["budget"]));

    const result = await createLoanAction({ ...VALID, propertyId: "property-1" });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.fieldErrors.propertyId?.[0]).toMatch(
      /Immobilier/,
    );
    expect(findPropertyMock).not.toHaveBeenCalled();
    expect(createLoanMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("links a property re-read from the session's workspace", async () => {
    const result = await createLoanAction({ ...VALID, propertyId: "property-1" });

    expect(result.status).toBe("ok");
    expect(findPropertyMock).toHaveBeenCalledWith("ws-1", "property-1");
    expect(createLoanMock.mock.calls[0][0]).toMatchObject({ propertyId: "property-1" });
  });

  it("refuses a property from another workspace", async () => {
    findPropertyMock.mockResolvedValue(null);

    const result = await createLoanAction({ ...VALID, propertyId: "property-foreign" });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/introuvable/i);
    expect(createLoanMock).not.toHaveBeenCalled();
  });

  it("logs only the error name when a repository error carries loan data", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      createLoanMock.mockRejectedValue(
        new Error("Prêt auto de test 25000.00 Banque de test"),
      );

      const result = await createLoanAction(VALID);

      expect(result.status).toBe("error");
      expect(JSON.stringify(result)).not.toMatch(/25000|Banque|Prêt auto/);
      expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
      const logged = spy.mock.calls.flat().join(" ");
      expect(logged).toMatch(/\[createLoan\] Error/);
      expect(logged).not.toMatch(/25000|Banque|Prêt auto/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("updateLoanAction", () => {
  it("re-reads the loan with the workspace scope and updates it", async () => {
    const result = await updateLoanAction({ ...VALID, id: "loan-1" });

    expect(result.status).toBe("ok");
    expect(findLoanMock).toHaveBeenCalledWith("ws-1", "loan-1");
    expect(updateLoanMock).toHaveBeenCalledTimes(1);
    expect(updateLoanMock.mock.calls[0][0]).toBe("ws-1");
    expect(updateLoanMock.mock.calls[0][1]).toBe("loan-1");
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "loan.update", entityId: "loan-1" }),
    );
  });

  it("refuses a foreign or unknown loan and writes nothing", async () => {
    findLoanMock.mockResolvedValue(null);

    const result = await updateLoanAction({ ...VALID, id: "loan-foreign" });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/introuvable/i);
    expect(updateLoanMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses to update an archived loan (read-only) and writes nothing", async () => {
    findLoanMock.mockResolvedValue({ id: "loan-1", propertyId: null, archived: true });

    const result = await updateLoanAction({ ...VALID, id: "loan-1" });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/archivé/i);
    expect(updateLoanMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("audits safe codes only on update (no purpose, amount, rate, lender or label)", async () => {
    await updateLoanAction({ ...VALID, id: "loan-1" });

    const audit = recordAuditEventSafelyMock.mock.calls[0][0] as {
      metadata: Record<string, unknown>;
    };
    expect(audit.metadata).toEqual({
      currency: "EUR",
      insuranceMode: "FIXED_MONTHLY",
      propertyLinked: false,
    });
    expect(JSON.stringify(audit.metadata)).not.toMatch(
      /25000|3\.45|VEHICLE|Banque|Prêt auto|notes/i,
    );
  });

  it("keeps an existing property link even when the real-estate module is inactive", async () => {
    requireModuleMock.mockResolvedValue(session(["budget"]));
    findLoanMock.mockResolvedValue({ id: "loan-1", propertyId: "property-1" });

    const result = await updateLoanAction({
      ...VALID,
      id: "loan-1",
      propertyId: "property-1",
    });

    expect(result.status).toBe("ok");
    expect(findPropertyMock).toHaveBeenCalledWith("ws-1", "property-1");
    expect(updateLoanMock).toHaveBeenCalledTimes(1);
  });
});

describe("loan archive and restore", () => {
  it("archives with one audit row that carries no amount", async () => {
    const result = await archiveLoanAction({ id: "loan-1" });

    expect(result.status).toBe("ok");
    expect(setLoanArchivedMock).toHaveBeenCalledWith("ws-1", "loan-1", true);

    const audit = recordAuditEventSafelyMock.mock.calls[0][0] as {
      action: string;
      entityType: string;
      entityId: string;
      metadata?: Record<string, unknown>;
    };
    expect(audit).toMatchObject({
      action: "loan.archive",
      entityType: "LOAN",
      entityId: "loan-1",
    });
    expect(audit.metadata).toBeUndefined();
  });

  it("restores the loan and records it", async () => {
    const result = await restoreLoanAction({ id: "loan-1" });

    expect(result.status).toBe("ok");
    expect(setLoanArchivedMock).toHaveBeenCalledWith("ws-1", "loan-1", false);
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "loan.restore", entityId: "loan-1" }),
    );
  });

  it("refuses a foreign loan and audits nothing", async () => {
    setLoanArchivedMock.mockResolvedValue(false);

    const result = await archiveLoanAction({ id: "loan-foreign" });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/introuvable/i);
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});

/** A fictitious, computable loan: 1 200,00 € at 0 % over 4 months, 300,00 € per period. */
const COMPUTABLE_LOAN = {
  id: "loan-1",
  label: "Prêt de test",
  lender: "Banque de test",
  notes: null,
  purpose: "CONSUMER",
  currency: "EUR",
  initialPrincipal: new Decimal("1200.00"),
  annualRate: new Decimal("0"),
  termMonths: 4,
  startDate: null,
  firstDueDate: new Date(Date.UTC(2026, 0, 5)),
  paymentDay: 5,
  interestOnlyMonths: 0,
  insuranceMode: "NONE",
  insuranceMonthlyAmount: null,
  insuranceRate: null,
  fees: null,
  propertyId: null,
  propertyName: null,
  outstandingBalance: null,
  balanceAsOf: null,
  archived: false,
  archivedAt: null,
  createdAt: new Date(Date.UTC(2026, 0, 1)),
  updatedAt: new Date(Date.UTC(2026, 0, 1)),
};

/** A fictitious outflow returned by the budget repository. */
const TRANSACTION = {
  id: "tx-1",
  type: "EXPENSE",
  amount: new Decimal("-300.00"),
  currency: "EUR",
  operationDate: new Date(Date.UTC(2026, 0, 5)),
  label: "Prélèvement de test",
  accountId: "account-1",
  accountName: "Compte de test",
  categoryId: null,
  categoryName: null,
  notes: null,
  externalRef: null,
  transferGroupId: null,
  reconciledAt: null,
  createdAt: new Date(Date.UTC(2026, 0, 5)),
  scope: "PRIVATE",
  canEdit: true,
  canChangeScope: true,
};

describe("linkLoanPaymentAction", () => {
  beforeEach(() => {
    findLoanMock.mockResolvedValue(COMPUTABLE_LOAN);
    findTransactionMock.mockResolvedValue(TRANSACTION);
    createLoanPaymentMock.mockResolvedValue({ id: "payment-1" });
  });

  it("links a transaction re-read in the viewer's workspace and audits identifiers only", async () => {
    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    expect(result.status).toBe("ok");
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write");
    expect(findLoanMock).toHaveBeenCalledWith("ws-1", "loan-1");
    expect(findTransactionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "user-1" },
      "tx-1",
    );
    expect(createLoanPaymentMock).toHaveBeenCalledWith({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    const audit = recordAuditEventSafelyMock.mock.calls[0][0] as {
      action: string;
      entityType: string;
      entityId: string;
      metadata?: Record<string, unknown>;
    };
    expect(audit).toMatchObject({
      action: "loan.payment_link",
      entityType: "LOAN",
      entityId: "loan-1",
      metadata: { transactionId: "tx-1", periodIndex: 0 },
    });
    expect(JSON.stringify(audit.metadata)).not.toMatch(/300|Prélèvement|Compte|account-1/);
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget/loans/loan-1");
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget");
  });

  it("refuses an invalid payload before any lookup or write", async () => {
    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: -1,
    });

    expect(result.status).toBe("invalid");
    expect(findLoanMock).not.toHaveBeenCalled();
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("checks the session before touching anything", async () => {
    requireModuleMock.mockRejectedValue(new Error("redirect:/login"));

    await expect(
      linkLoanPaymentAction({ loanId: "loan-1", transactionId: "tx-1", periodIndex: 0 }),
    ).rejects.toThrow("redirect:/login");
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("is refused without the budget entitlement", async () => {
    requireModuleMock.mockRejectedValue(new Error("not-found"));

    await expect(
      linkLoanPaymentAction({ loanId: "loan-1", transactionId: "tx-1", periodIndex: 0 }),
    ).rejects.toThrow("not-found");
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write");
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses an archived loan (read-only)", async () => {
    findLoanMock.mockResolvedValue({ ...COMPUTABLE_LOAN, archived: true });

    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/archivé/i);
    expect(findTransactionMock).not.toHaveBeenCalled();
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses a loan or a transaction from another workspace", async () => {
    findLoanMock.mockResolvedValue(null);
    const missingLoan = await linkLoanPaymentAction({
      loanId: "loan-foreign",
      transactionId: "tx-1",
      periodIndex: 0,
    });
    expect(missingLoan.status).toBe("invalid");
    expect(findTransactionMock).not.toHaveBeenCalled();

    findLoanMock.mockResolvedValue(COMPUTABLE_LOAN);
    findTransactionMock.mockResolvedValue(null);
    const foreignTransaction = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-foreign",
      periodIndex: 0,
    });
    expect(foreignTransaction.status).toBe("invalid");
    expect(foreignTransaction.status === "invalid" && foreignTransaction.message).toMatch(
      /introuvable/i,
    );
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses a transaction in another currency", async () => {
    findTransactionMock.mockResolvedValue({ ...TRANSACTION, currency: "USD" });

    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/devise|USD|EUR/i);
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses an inflow: only an outflow can settle an instalment", async () => {
    findTransactionMock.mockResolvedValue({ ...TRANSACTION, amount: new Decimal("300.00") });

    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    expect(result.status).toBe("invalid");
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses a loan whose schedule is not computable", async () => {
    findLoanMock.mockResolvedValue({ ...COMPUTABLE_LOAN, annualRate: null });

    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/échéancier/i);
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses a period outside the schedule", async () => {
    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 4,
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/hors de l'échéancier/i);
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses a transaction already linked to a loan", async () => {
    createLoanPaymentMock.mockRejectedValue({ code: "P2002" });

    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/déjà rattachée/i);
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("answers a transaction deleted between lookup and insert with a clear refusal", async () => {
    createLoanPaymentMock.mockRejectedValue({ code: "P2003" });

    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-1",
      periodIndex: 0,
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/introuvable/i);
    expect(result.status === "invalid" && result.message).not.toMatch(/session/i);
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});

describe("unlinkLoanPaymentAction", () => {
  const LINK = {
    id: "payment-1",
    periodIndex: 0,
    transaction: {
      id: "tx-1",
      label: "Prélèvement de test",
      amount: new Decimal("-300.00"),
      currency: "EUR",
      operationDate: new Date(Date.UTC(2026, 0, 5)),
      accountId: "account-1",
      accountName: "Compte de test",
      type: "EXPENSE",
    },
  };

  beforeEach(() => {
    findLoanMock.mockResolvedValue(COMPUTABLE_LOAN);
    findLoanPaymentMock.mockResolvedValue(LINK);
    deleteLoanPaymentMock.mockResolvedValue(true);
  });

  it("removes only the link and audits identifiers only", async () => {
    const result = await unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-1" });

    expect(result.status).toBe("ok");
    expect(findLoanMock).toHaveBeenCalledWith("ws-1", "loan-1");
    expect(findLoanPaymentMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "user-1" },
      "loan-1",
      "payment-1",
    );
    expect(deleteLoanPaymentMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "user-1" },
      { loanId: "loan-1", paymentId: "payment-1" },
    );

    const audit = recordAuditEventSafelyMock.mock.calls[0][0] as {
      action: string;
      entityType: string;
      entityId: string;
      metadata?: Record<string, unknown>;
    };
    expect(audit).toMatchObject({
      action: "loan.payment_unlink",
      entityType: "LOAN",
      entityId: "loan-1",
      metadata: { paymentId: "payment-1", transactionId: "tx-1", periodIndex: 0 },
    });
    expect(JSON.stringify(audit.metadata)).not.toMatch(/300|Prélèvement|Compte|account-1/);
    expect(revalidatePathMock).toHaveBeenCalledWith("/budget/loans/loan-1");
  });

  it("omits a null period index from the audit metadata", async () => {
    findLoanPaymentMock.mockResolvedValue({ ...LINK, periodIndex: null });

    const result = await unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-1" });

    expect(result.status).toBe("ok");
    const audit = recordAuditEventSafelyMock.mock.calls[0][0] as {
      metadata?: Record<string, unknown>;
    };
    expect(audit.metadata).toEqual({ paymentId: "payment-1", transactionId: "tx-1" });
  });

  it("refuses an invalid payload before any lookup", async () => {
    const result = await unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "" });

    expect(result.status).toBe("invalid");
    expect(findLoanMock).not.toHaveBeenCalled();
    expect(deleteLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("checks the session and the budget entitlement before touching anything", async () => {
    requireModuleMock.mockRejectedValue(new Error("redirect:/login"));
    await expect(
      unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-1" }),
    ).rejects.toThrow("redirect:/login");

    requireModuleMock.mockRejectedValue(new Error("not-found"));
    await expect(
      unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-1" }),
    ).rejects.toThrow("not-found");
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "write");
    expect(deleteLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses an archived loan (read-only)", async () => {
    findLoanMock.mockResolvedValue({ ...COMPUTABLE_LOAN, archived: true });

    const result = await unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-1" });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/archivé/i);
    expect(deleteLoanPaymentMock).not.toHaveBeenCalled();
  });

  it("refuses a foreign or unknown loan and a missing link", async () => {
    findLoanMock.mockResolvedValue(null);
    const foreign = await unlinkLoanPaymentAction({ loanId: "loan-foreign", paymentId: "payment-1" });
    expect(foreign.status).toBe("invalid");
    expect(findLoanPaymentMock).not.toHaveBeenCalled();

    findLoanMock.mockResolvedValue(COMPUTABLE_LOAN);
    findLoanPaymentMock.mockResolvedValue(null);
    const missing = await unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-foreign" });
    expect(missing.status).toBe("invalid");
    expect(missing.status === "invalid" && missing.message).toMatch(/introuvable/i);
    expect(deleteLoanPaymentMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses when the scoped delete matched nothing", async () => {
    deleteLoanPaymentMock.mockResolvedValue(false);

    const result = await unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-1" });

    expect(result.status).toBe("invalid");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});

/** Fictitious simulation values only: the reference fixture of M21-02. */
const VALID_SIMULATION = {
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
  lender: "",
  purpose: "MORTGAGE",
  propertyId: "",
};

describe("simulateLoanAction", () => {
  it("returns the serialised reference fixture and writes nothing", async () => {
    const result = await simulateLoanAction(VALID_SIMULATION);

    expect(result.status).toBe("ok");
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "read");
    if (result.status === "ok") {
      expect(result.simulation.monthlyPayment).toBe("1154.79");
      expect(result.simulation.totalInterest).toBe("77148.73");
      expect(result.simulation.totalCost).toBe("77148.73");
      expect(result.simulation.endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(result.simulation.loanForm.id).toBe("");
      // Feb 2026 → Jan 2046 inclusive spans 21 calendar years.
      expect(result.simulation.years).toHaveLength(21);
      expect(result.simulation.years[0].year).toBe(2026);
      expect(result.simulation.years[20].year).toBe(2046);
      // No budget rows are mocked here: the verdict must be "insufficient data", never guessed.
      expect(result.simulation.affordability.verdict).toBe("INSUFFICIENT_DATA");
      expect(result.simulation.affordability.missing.length).toBeGreaterThan(0);
    }

    expect(findPropertyMock).not.toHaveBeenCalled();
    expect(createLoanMock).not.toHaveBeenCalled();
    expect(updateLoanMock).not.toHaveBeenCalled();
    expect(setLoanArchivedMock).not.toHaveBeenCalled();
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();

    const audit = recordAuditEventSafelyMock.mock.calls[0][0] as {
      action: string;
      entityType: string;
      metadata: Record<string, unknown>;
    };
    expect(audit).toMatchObject({
      action: "loan.simulation",
      entityType: "LOAN",
    });
    expect(audit.metadata).toEqual({
      currency: "EUR",
      insuranceMode: "NONE",
      termMonths: 240,
      verdict: "INSUFFICIENT_DATA",
    });
    expect(JSON.stringify(audit.metadata)).not.toMatch(
      /200000|3\.45|1154\.79|MORTGAGE|Banque|income|4000/i,
    );
  });

  it("computes the affordability verdict server-side from three complete months of the session's data", async () => {
    listAffordabilityTransactionsMock.mockImplementation(
      (_viewer: unknown, options: { from: Date }) => {
        const rows = [0, 1, 2].flatMap((offset) => {
          const date = new Date(
            Date.UTC(options.from.getUTCFullYear(), options.from.getUTCMonth() + offset, 15),
          );
          return [
            {
              type: "INCOME",
              amount: new Decimal("4000.00"),
              currency: "EUR",
              operationDate: date,
              transferGroupId: null,
            },
            {
              type: "EXPENSE",
              amount: new Decimal("-1500.00"),
              currency: "EUR",
              operationDate: date,
              transferGroupId: null,
            },
          ];
        });
        return Promise.resolve(rows);
      },
    );

    // A workspace id sent by the browser is ignored: the session's workspace is read.
    const result = await simulateLoanAction({
      ...VALID_SIMULATION,
      workspaceId: "ws-someone-else",
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.simulation.affordability.verdict).toBe("ACCEPTABLE");
      expect(result.simulation.affordability.inputs.income.value).toBe("4000.00");
      expect(result.simulation.affordability.inputs.realExpenses.value).toBe("1500.00");
      expect(result.simulation.affordability.inputs.newInstalment).toEqual({
        value: "1154.79",
        source: "DERIVED",
      });
    }
    expect(listAffordabilityTransactionsMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "user-1" },
      expect.objectContaining({ currency: "EUR" }),
    );
    expect(listLoansMock).toHaveBeenCalledWith("ws-1");
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "loan.simulation",
        metadata: { currency: "EUR", insuranceMode: "NONE", termMonths: 240, verdict: "ACCEPTABLE" },
      }),
    );
  });

  it("refuses an invalid payload with field errors and no result", async () => {
    const missingRate = await simulateLoanAction({ ...VALID_SIMULATION, annualRate: "" });
    expect(missingRate.status).toBe("invalid");
    expect(missingRate.status === "invalid" && missingRate.fieldErrors.annualRate?.[0]).toMatch(
      /taux/i,
    );

    const overCap = await simulateLoanAction({
      ...VALID_SIMULATION,
      termValue: "51",
      termUnit: "YEARS",
    });
    expect(overCap.status).toBe("invalid");
    expect(overCap.status === "invalid" && overCap.fieldErrors.termValue?.[0]).toMatch(/600/);

    const missingInsurance = await simulateLoanAction({
      ...VALID_SIMULATION,
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: "",
    });
    expect(missingInsurance.status).toBe("invalid");
    expect(
      missingInsurance.status === "invalid" &&
        missingInsurance.fieldErrors.insuranceMonthlyAmount?.[0],
    ).toMatch(/assurance/i);

    expect(findPropertyMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("re-reads a linked property in the session's workspace, ignoring a browser workspace id", async () => {
    findPropertyMock.mockResolvedValue(null);

    const result = await simulateLoanAction({
      ...VALID_SIMULATION,
      propertyId: "property-foreign",
      workspaceId: "ws-someone-else",
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.fieldErrors.propertyId?.[0]).toMatch(
      /introuvable/i,
    );
    expect(findPropertyMock).toHaveBeenCalledWith("ws-1", "property-foreign");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();

    findPropertyMock.mockResolvedValue({ id: "property-1", name: "Bien de test" });
    const accepted = await simulateLoanAction({
      ...VALID_SIMULATION,
      propertyId: "property-1",
    });
    expect(accepted.status).toBe("ok");
    if (accepted.status === "ok") {
      expect(accepted.simulation.loanForm.propertyId).toBe("property-1");
    }
  });

  it("refuses a property link when the real-estate module is inactive", async () => {
    requireModuleMock.mockResolvedValue(session(["budget"]));

    const result = await simulateLoanAction({
      ...VALID_SIMULATION,
      propertyId: "property-1",
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.fieldErrors.propertyId?.[0]).toMatch(
      /Immobilier/,
    );
    expect(findPropertyMock).not.toHaveBeenCalled();
  });

  it("checks the session and the budget entitlement before reading anything", async () => {
    requireModuleMock.mockRejectedValue(new Error("redirect:/login"));
    await expect(simulateLoanAction(VALID_SIMULATION)).rejects.toThrow("redirect:/login");

    requireModuleMock.mockRejectedValue(new Error("not-found"));
    await expect(simulateLoanAction(VALID_SIMULATION)).rejects.toThrow("not-found");
    expect(requireModuleMock).toHaveBeenCalledWith("budget", "read");
    expect(findPropertyMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});
