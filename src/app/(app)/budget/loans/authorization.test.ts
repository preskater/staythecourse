import { beforeEach, describe, expect, it, vi } from "vitest";
import { passwordTag } from "@/lib/auth/password";
import type { WorkspaceRole } from "@/modules/identity/workspace";

const authMock = vi.fn();
const findActiveSessionMock = vi.fn();
const touchSessionMock = vi.fn();
const findOwnerByIdMock = vi.fn();
const listMembershipsMock = vi.fn();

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
const recordAuditEventSafelyMock = vi.fn();
const revalidatePathMock = vi.fn();

vi.mock("@/auth", () => ({ auth: () => authMock() }));
vi.mock("@/modules/identity/sessions", () => ({
  findActiveSession: (...args: unknown[]) => findActiveSessionMock(...args),
  touchSession: (...args: unknown[]) => touchSessionMock(...args),
}));
vi.mock("@/modules/identity/repository", () => ({
  findOwnerById: (...args: unknown[]) => findOwnerByIdMock(...args),
  listMemberships: (...args: unknown[]) => listMembershipsMock(...args),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));
vi.mock("@/modules/budget/repository", () => ({
  findTransaction: (...args: unknown[]) => findTransactionMock(...args),
}));
vi.mock("@/modules/real-estate/repository", () => ({
  findProperty: (...args: unknown[]) => findPropertyMock(...args),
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
  listLoanPayments: vi.fn(),
  listWorkspaceLoanPayments: vi.fn(),
  listLoanPaymentCandidates: vi.fn(),
  listAffordabilityTransactions: (...args: unknown[]) =>
    listAffordabilityTransactionsMock(...args),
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

/**
 * Forged direct calls to every loan Server Action, through the real guard.
 *
 * The session resolution, workspace membership, module entitlement and permission
 * matrix are the production code; only identity lookups and repositories are mocked.
 * A refused call reaches no repository and writes no audit row.
 */
const owner = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  passwordHash: "$2b$12$authz-test-hash",
};

const sessionRecord = {
  id: "session-1",
  lastSeenAt: new Date(),
  user: owner,
};

const validToken = {
  user: { id: owner.id, email: owner.email, name: owner.name },
  passwordTag: passwordTag(owner.passwordHash),
  sessionId: sessionRecord.id,
};

function membership(
  role: WorkspaceRole = "OWNER",
  modules: string[] = ["budget", "real-estate"],
) {
  return {
    id: "ws-1",
    name: "Espace",
    kind: "PERSONAL",
    role,
    modules,
  };
}

const VALID_LOAN = {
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

const WRITE_CALLS: (() => Promise<unknown>)[] = [
  () => createLoanAction(VALID_LOAN),
  () => updateLoanAction({ ...VALID_LOAN, id: "loan-1" }),
  () => archiveLoanAction({ id: "loan-1" }),
  () => restoreLoanAction({ id: "loan-1" }),
  () => linkLoanPaymentAction({ loanId: "loan-1", transactionId: "tx-1", periodIndex: 0 }),
  () => unlinkLoanPaymentAction({ loanId: "loan-1", paymentId: "payment-1" }),
];

function expectNoRepositoryOrAudit(): void {
  expect(findLoanMock).not.toHaveBeenCalled();
  expect(createLoanMock).not.toHaveBeenCalled();
  expect(updateLoanMock).not.toHaveBeenCalled();
  expect(setLoanArchivedMock).not.toHaveBeenCalled();
  expect(findLoanPaymentMock).not.toHaveBeenCalled();
  expect(createLoanPaymentMock).not.toHaveBeenCalled();
  expect(deleteLoanPaymentMock).not.toHaveBeenCalled();
  expect(findTransactionMock).not.toHaveBeenCalled();
  expect(findPropertyMock).not.toHaveBeenCalled();
  expect(listLoansMock).not.toHaveBeenCalled();
  expect(listAffordabilityTransactionsMock).not.toHaveBeenCalled();
  expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockReset().mockResolvedValue(validToken);
  findActiveSessionMock.mockReset().mockResolvedValue(sessionRecord);
  touchSessionMock.mockReset().mockResolvedValue(undefined);
  findOwnerByIdMock.mockReset().mockResolvedValue(owner);
  listMembershipsMock.mockReset().mockResolvedValue([membership()]);
  findLoanMock.mockReset().mockResolvedValue(null);
  createLoanMock.mockReset().mockResolvedValue({ id: "loan-1" });
  updateLoanMock.mockReset().mockResolvedValue(true);
  setLoanArchivedMock.mockReset().mockResolvedValue(true);
  findLoanPaymentMock.mockReset().mockResolvedValue(null);
  createLoanPaymentMock.mockReset().mockResolvedValue({ id: "payment-1" });
  deleteLoanPaymentMock.mockReset().mockResolvedValue(true);
  listLoansMock.mockReset().mockResolvedValue([]);
  listAffordabilityTransactionsMock.mockReset().mockResolvedValue([]);
  findTransactionMock.mockReset().mockResolvedValue(null);
  findPropertyMock.mockReset().mockResolvedValue(null);
  recordAuditEventSafelyMock.mockReset().mockResolvedValue(undefined);
  revalidatePathMock.mockReset();
});

describe("loan Server Actions: real guard matrix", () => {
  it("refuses every unauthenticated call with a login redirect before any read", async () => {
    authMock.mockResolvedValue(null);

    for (const call of [...WRITE_CALLS, () => simulateLoanAction(VALID_SIMULATION)]) {
      await expect(call()).rejects.toThrow("redirect:/login");
    }

    expectNoRepositoryOrAudit();
  });

  it("refuses an authenticated user without workspace membership like a signed-out one", async () => {
    listMembershipsMock.mockResolvedValue([]);

    for (const call of [...WRITE_CALLS, () => simulateLoanAction(VALID_SIMULATION)]) {
      await expect(call()).rejects.toThrow("redirect:/login");
    }

    expectNoRepositoryOrAudit();
  });

  it("refuses a member without the budget entitlement (404) before any read", async () => {
    listMembershipsMock.mockResolvedValue([membership("MEMBER", ["real-estate"])]);

    for (const call of [...WRITE_CALLS, () => simulateLoanAction(VALID_SIMULATION)]) {
      await expect(call()).rejects.toThrow("not-found");
    }

    expectNoRepositoryOrAudit();
  });

  it("refuses a viewer's forged writes (404) before any read", async () => {
    listMembershipsMock.mockResolvedValue([membership("VIEWER")]);

    for (const call of WRITE_CALLS) {
      await expect(call()).rejects.toThrow("not-found");
    }

    expectNoRepositoryOrAudit();
  });

  it("refuses a property link without the real-estate entitlement", async () => {
    listMembershipsMock.mockResolvedValue([membership("MEMBER", ["budget"])]);

    const created = await createLoanAction({ ...VALID_LOAN, propertyId: "property-1" });
    expect(created.status).toBe("invalid");
    expect(created.status === "invalid" && created.fieldErrors.propertyId?.[0]).toMatch(
      /Immobilier/,
    );

    const simulated = await simulateLoanAction({
      ...VALID_SIMULATION,
      propertyId: "property-1",
    });
    expect(simulated.status).toBe("invalid");
    expect(simulated.status === "invalid" && simulated.fieldErrors.propertyId?.[0]).toMatch(
      /Immobilier/,
    );

    expect(findPropertyMock).not.toHaveBeenCalled();
    expect(createLoanMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("ignores a forged workspace id and uses the session workspace", async () => {
    const created = await createLoanAction({ ...VALID_LOAN, workspaceId: "ws-someone-else" });

    expect(created.status).toBe("ok");
    expect(createLoanMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-1", userId: "user-1" }),
    );
    expect(recordAuditEventSafelyMock.mock.calls[0][0]).toMatchObject({
      workspaceId: "ws-1",
      actorId: "user-1",
      action: "loan.create",
    });

    const simulated = await simulateLoanAction({
      ...VALID_SIMULATION,
      workspaceId: "ws-someone-else",
    });
    expect(simulated.status).toBe("ok");
    expect(listAffordabilityTransactionsMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "user-1" },
      expect.objectContaining({ currency: "EUR" }),
    );
    expect(recordAuditEventSafelyMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: "ws-1", action: "loan.simulation" }),
    );
  });

  it("refuses to update an archived loan and a deleted or unknown loan id", async () => {
    findLoanMock.mockResolvedValue({ id: "loan-1", propertyId: null, archived: true });
    const archived = await updateLoanAction({ ...VALID_LOAN, id: "loan-1" });
    expect(archived.status).toBe("invalid");
    expect(archived.status === "invalid" && archived.message).toMatch(/archivé/i);
    expect(updateLoanMock).not.toHaveBeenCalled();

    findLoanMock.mockResolvedValue(null);
    const deleted = await updateLoanAction({ ...VALID_LOAN, id: "loan-deleted" });
    expect(deleted.status).toBe("invalid");
    expect(deleted.status === "invalid" && deleted.message).toMatch(/introuvable/i);
    expect(updateLoanMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses linking a transaction from another workspace", async () => {
    findLoanMock.mockResolvedValue({
      id: "loan-1",
      archived: false,
      currency: "EUR",
      propertyId: null,
    });
    findTransactionMock.mockResolvedValue(null);

    const result = await linkLoanPaymentAction({
      loanId: "loan-1",
      transactionId: "tx-foreign",
      periodIndex: 0,
    });

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toMatch(/introuvable/i);
    expect(findTransactionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "user-1" },
      "tx-foreign",
    );
    expect(createLoanPaymentMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});
