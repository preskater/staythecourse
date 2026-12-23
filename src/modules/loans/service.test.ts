import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionType } from "@/modules/budget/domain";
import type { Currency } from "@/lib/money";
import type { LoanSummary } from "./domain";
import type { LoanPaymentLink, PaymentCandidate } from "./reimbursement";

const findPropertyMock = vi.fn();
const findLoanMock = vi.fn();
const listLoansMock = vi.fn();
const listLoanPaymentsMock = vi.fn();
const listWorkspaceLoanPaymentsMock = vi.fn();
const listLoanPaymentCandidatesMock = vi.fn();
const createLoanMock = vi.fn();
const updateLoanMock = vi.fn();

vi.mock("@/modules/real-estate/repository", () => ({
  findProperty: (...args: unknown[]) => findPropertyMock(...args),
}));
vi.mock("./repository", () => ({
  findLoan: (...args: unknown[]) => findLoanMock(...args),
  listLoans: (...args: unknown[]) => listLoansMock(...args),
  listLoanPayments: (...args: unknown[]) => listLoanPaymentsMock(...args),
  listWorkspaceLoanPayments: (...args: unknown[]) => listWorkspaceLoanPaymentsMock(...args),
  listLoanPaymentCandidates: (...args: unknown[]) => listLoanPaymentCandidatesMock(...args),
  createLoan: (...args: unknown[]) => createLoanMock(...args),
  updateLoan: (...args: unknown[]) => updateLoanMock(...args),
}));

const { listLoanGroups, readLoanDetail, suggestPaymentCandidates } = await import("./service");

function loanSummary(overrides: Partial<LoanSummary> = {}): LoanSummary {
  return {
    id: "loan-1",
    label: "Prêt de test",
    lender: null,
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

function link(loanId: string, amount: string, currency: Currency = "EUR"): LoanPaymentLink & {
  loanId: string;
} {
  return {
    id: `payment-${loanId}`,
    loanId,
    periodIndex: 0,
    transaction: {
      id: `tx-${loanId}`,
      label: "Prélèvement de test",
      amount: new Decimal(amount),
      currency,
      operationDate: new Date(Date.UTC(2026, 0, 5)),
      accountId: "account-1",
      accountName: "Compte de test",
      type: "EXPENSE",
    },
  };
}

function candidate(id: string, overrides: Partial<PaymentCandidate> = {}): PaymentCandidate {
  return {
    id,
    label: "Prélèvement de test",
    amount: new Decimal("-300.00"),
    currency: "EUR",
    operationDate: new Date(Date.UTC(2026, 0, 5)),
    accountId: "account-1",
    accountName: "Compte de test",
    type: "EXPENSE" as TransactionType,
    ...overrides,
  };
}

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };

beforeEach(() => {
  vi.clearAllMocks();
  findLoanMock.mockResolvedValue(null);
  listLoansMock.mockResolvedValue([]);
  listLoanPaymentsMock.mockResolvedValue([]);
  listWorkspaceLoanPaymentsMock.mockResolvedValue([]);
  listLoanPaymentCandidatesMock.mockResolvedValue([]);
});

describe("listLoanGroups", () => {
  it("sums reimbursements per currency and discloses loans without a schedule", async () => {
    const eurScheduled = loanSummary({ id: "loan-eur" });
    const eurUnscheduled = loanSummary({ id: "loan-no-rate", annualRate: null });
    const usdScheduled = loanSummary({ id: "loan-usd", currency: "USD" });
    listLoansMock.mockResolvedValue([eurScheduled, eurUnscheduled, usdScheduled]);
    listWorkspaceLoanPaymentsMock.mockResolvedValue([
      link("loan-eur", "-300.00"),
      link("loan-usd", "-300.00", "USD"),
    ]);

    const groups = await listLoanGroups(VIEWER);

    expect(listWorkspaceLoanPaymentsMock).toHaveBeenCalledWith(VIEWER);
    expect(groups.map((group) => group.currency)).toEqual(["EUR", "USD"]);

    const eur = groups[0];
    expect(eur.scheduledLoanCount).toBe(1);
    expect(eur.unscheduledLoanCount).toBe(1);
    expect(eur.totals?.principalReimbursed.toFixed(2)).toBe("300.00");
    expect(eur.totals?.remainingToPay.toFixed(2)).toBe("900.00");
    expect(eur.totals?.interestPaid.toFixed(2)).toBe("0.00");

    const usd = groups[1];
    expect(usd.totals?.remainingToPay.toFixed(2)).toBe("900.00");
    expect(usd.unscheduledLoanCount).toBe(0);
  });

  it("keeps the registry list at two repository queries regardless of the loan count", async () => {
    listLoansMock.mockResolvedValue(
      Array.from({ length: 25 }, (_, index) => loanSummary({ id: `loan-${index}` })),
    );

    await listLoanGroups(VIEWER);

    expect(listLoansMock).toHaveBeenCalledTimes(1);
    expect(listWorkspaceLoanPaymentsMock).toHaveBeenCalledTimes(1);
    expect(listLoanPaymentsMock).not.toHaveBeenCalled();
    expect(listLoanPaymentCandidatesMock).not.toHaveBeenCalled();
  });

  it("returns a null total when no loan of the currency has a computable schedule", async () => {
    listLoansMock.mockResolvedValue([loanSummary({ id: "loan-no-rate", annualRate: null })]);

    const [group] = await listLoanGroups(VIEWER);

    expect(group.totals).toBeNull();
    expect(group.scheduledLoanCount).toBe(0);
    expect(group.unscheduledLoanCount).toBe(1);
  });
});

describe("readLoanDetail", () => {
  it("reads the loan in the workspace and reconciles its visible links", async () => {
    const loan = loanSummary({ outstandingBalance: new Decimal("1200.00") });
    findLoanMock.mockResolvedValue(loan);
    listLoanPaymentsMock.mockResolvedValue([link("loan-1", "-300.00")]);

    const detail = await readLoanDetail({
      viewer: VIEWER,
      loanId: "loan-1",
      today: new Date(Date.UTC(2026, 1, 10)),
    });

    expect(findLoanMock).toHaveBeenCalledWith("ws-1", "loan-1");
    expect(listLoanPaymentsMock).toHaveBeenCalledWith(VIEWER, "loan-1");
    expect(detail?.schedule.ok).toBe(true);
    expect(detail?.reimbursement?.totals.remainingToPay.toFixed(2)).toBe("900.00");
    expect(detail?.reimbursement?.outstanding.discrepancy?.toFixed(2)).toBe("-300.00");
  });

  it("computes a 300-period schedule in memory with one loan read and one links read", async () => {
    const loan = loanSummary({ id: "loan-1", termMonths: 300 });
    findLoanMock.mockResolvedValue(loan);

    const detail = await readLoanDetail({ viewer: VIEWER, loanId: "loan-1" });

    expect(detail?.schedule.ok).toBe(true);
    if (detail?.schedule.ok) {
      expect(detail.schedule.schedule.periods).toHaveLength(300);
    }
    expect(findLoanMock).toHaveBeenCalledTimes(1);
    expect(listLoanPaymentsMock).toHaveBeenCalledTimes(1);
    expect(listLoanPaymentCandidatesMock).not.toHaveBeenCalled();
  });

  it("reads a foreign or unknown loan as not found", async () => {
    expect(await readLoanDetail({ viewer: VIEWER, loanId: "loan-foreign" })).toBeNull();
    expect(listLoanPaymentsMock).not.toHaveBeenCalled();
  });

  it("keeps the links readable when the schedule cannot be computed", async () => {
    findLoanMock.mockResolvedValue(loanSummary({ annualRate: null }));
    listLoanPaymentsMock.mockResolvedValue([link("loan-1", "-300.00")]);

    const detail = await readLoanDetail({ viewer: VIEWER, loanId: "loan-1" });

    expect(detail?.schedule.ok).toBe(false);
    expect(detail?.reimbursement).toBeNull();
    expect(detail?.links).toHaveLength(1);
  });
});

describe("suggestPaymentCandidates", () => {
  it("queries the due-date window in the loan currency and ranks visible candidates", async () => {
    const loan = loanSummary();
    const period = {
      dueDate: new Date(Date.UTC(2026, 0, 5)),
      expected: { totalPayment: new Decimal("300.00") },
    };
    listLoanPaymentCandidatesMock.mockResolvedValue([
      candidate("tx-loan-1", { amount: new Decimal("-300.00") }),
      candidate("transfer", { type: "TRANSFER" }),
      candidate("suggested", { operationDate: new Date(Date.UTC(2026, 0, 7)) }),
    ]);

    const candidates = await suggestPaymentCandidates({
      viewer: VIEWER,
      loan,
      period,
      links: [link("loan-1", "-300.00")],
      includeTransfers: false,
    });

    expect(listLoanPaymentCandidatesMock).toHaveBeenCalledWith(VIEWER, {
      currency: "EUR",
      from: new Date(Date.UTC(2026, 0, 5) - 45 * 86_400_000),
      to: new Date(Date.UTC(2026, 0, 5) + 45 * 86_400_000),
      includeTransfers: false,
    });
    expect(candidates.map((entry) => entry.id)).toEqual(["suggested"]);
  });

  it("includes transfers when the owner explicitly asks", async () => {
    const loan = loanSummary();
    listLoanPaymentCandidatesMock.mockResolvedValue([
      candidate("transfer", { type: "TRANSFER" }),
    ]);

    const candidates = await suggestPaymentCandidates({
      viewer: VIEWER,
      loan,
      period: {
        dueDate: new Date(Date.UTC(2026, 0, 5)),
        expected: { totalPayment: new Decimal("300.00") },
      },
      links: [],
      includeTransfers: true,
    });

    expect(listLoanPaymentCandidatesMock).toHaveBeenCalledWith(
      VIEWER,
      expect.objectContaining({ includeTransfers: true }),
    );
    expect(candidates.map((entry) => entry.id)).toEqual(["transfer"]);
  });
});
