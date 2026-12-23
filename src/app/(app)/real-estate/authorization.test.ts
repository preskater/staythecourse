import { beforeEach, describe, expect, it, vi } from "vitest";
import { passwordTag } from "@/lib/auth/password";
import type { WorkspaceRole } from "@/modules/identity/workspace";

const authMock = vi.fn();
const findActiveSessionMock = vi.fn();
const touchSessionMock = vi.fn();
const findOwnerByIdMock = vi.fn();
const listMembershipsMock = vi.fn();

const findPropertyMock = vi.fn();
const findLoanMock = vi.fn();
const createLoanMock = vi.fn();
const updateLoanMock = vi.fn();
const deleteLoanMock = vi.fn();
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
  findTransaction: vi.fn(),
  findTransactionRef: vi.fn(),
  createTransaction: vi.fn(),
}));
vi.mock("@/modules/real-estate/repository", () => ({
  findProperty: (...args: unknown[]) => findPropertyMock(...args),
  findLoan: (...args: unknown[]) => findLoanMock(...args),
  createLoan: (...args: unknown[]) => createLoanMock(...args),
  updateLoan: (...args: unknown[]) => updateLoanMock(...args),
  deleteLoan: (...args: unknown[]) => deleteLoanMock(...args),
  createProperty: vi.fn(),
  createCashflow: vi.fn(),
  updateProperty: vi.fn(),
  deleteProperty: vi.fn(),
  getPropertyDetail: vi.fn(),
  savePropertySale: vi.fn(),
  findPropertyEvent: vi.fn(),
  createPropertyEvent: vi.fn(),
  updatePropertyEvent: vi.fn(),
  deletePropertyEvent: vi.fn(),
  createPropertyValuation: vi.fn(),
}));

const {
  createLoanAction,
  updateLoanAction,
  deleteLoanAction,
} = await import("./actions");

/**
 * Property-loan Server Actions (legacy financing form) through the real guard.
 *
 * They write the unified Loan registry, so they require the real-estate write
 * entitlement, the session workspace and membership — never a browser workspace id.
 */
const owner = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  passwordHash: "$2b$12$real-estate-authz-hash",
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
  propertyId: "property-1",
  label: "Crédit immobilier",
  currency: "EUR",
  initialPrincipal: "250000,00",
  outstandingBalance: "198500,00",
  balanceAsOf: "2026-01-01",
  interestRate: "3,45",
  termMonths: "240",
  paymentAmount: "1250,00",
  insuranceAmount: "45,00",
  startDate: "2021-06-01",
  endDate: "2041-06-01",
  notes: "",
};

const CALLS: (() => Promise<unknown>)[] = [
  () => createLoanAction(VALID_LOAN),
  () => updateLoanAction({ ...VALID_LOAN, id: "loan-1" }),
  () => deleteLoanAction({ id: "loan-1" }),
];

function expectNoWrite(): void {
  expect(findPropertyMock).not.toHaveBeenCalled();
  expect(findLoanMock).not.toHaveBeenCalled();
  expect(createLoanMock).not.toHaveBeenCalled();
  expect(updateLoanMock).not.toHaveBeenCalled();
  expect(deleteLoanMock).not.toHaveBeenCalled();
  expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockReset().mockResolvedValue(validToken);
  findActiveSessionMock.mockReset().mockResolvedValue(sessionRecord);
  touchSessionMock.mockReset().mockResolvedValue(undefined);
  findOwnerByIdMock.mockReset().mockResolvedValue(owner);
  listMembershipsMock.mockReset().mockResolvedValue([membership()]);
  findPropertyMock.mockReset().mockResolvedValue({ id: "property-1", name: "Bien" });
  findLoanMock.mockReset().mockResolvedValue({ id: "loan-1" });
  createLoanMock.mockReset().mockResolvedValue({ id: "loan-1" });
  updateLoanMock.mockReset().mockResolvedValue(true);
  deleteLoanMock.mockReset().mockResolvedValue(true);
  recordAuditEventSafelyMock.mockReset().mockResolvedValue(undefined);
  revalidatePathMock.mockReset();
});

describe("property-loan Server Actions: real guard matrix", () => {
  it("refuses every unauthenticated call before any read", async () => {
    authMock.mockResolvedValue(null);

    for (const call of CALLS) {
      await expect(call()).rejects.toThrow("redirect:/login");
    }
    expectNoWrite();
  });

  it("refuses an authenticated user without workspace membership", async () => {
    listMembershipsMock.mockResolvedValue([]);

    for (const call of CALLS) {
      await expect(call()).rejects.toThrow("redirect:/login");
    }
    expectNoWrite();
  });

  it("refuses a budget-only member without the real-estate entitlement", async () => {
    listMembershipsMock.mockResolvedValue([membership("MEMBER", ["budget"])]);

    for (const call of CALLS) {
      await expect(call()).rejects.toThrow("not-found");
    }
    expectNoWrite();
  });

  it("refuses a viewer's forged write", async () => {
    listMembershipsMock.mockResolvedValue([membership("VIEWER")]);

    for (const call of CALLS) {
      await expect(call()).rejects.toThrow("not-found");
    }
    expectNoWrite();
  });

  it("writes for an entitled owner in the session workspace and audits safe codes", async () => {
    const result = await createLoanAction({
      ...VALID_LOAN,
      // A forged workspace id is ignored: the action has no such field and uses the session.
      workspaceId: "ws-someone-else",
    });

    expect(result.status).toBe("ok");
    expect(findPropertyMock).toHaveBeenCalledWith("ws-1", "property-1");
    expect(createLoanMock.mock.calls[0][0]).toBe("ws-1");
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        action: "loan.create",
        entityId: "loan-1",
        metadata: { currency: "EUR", propertyLinked: true },
      }),
    );
  });
});
