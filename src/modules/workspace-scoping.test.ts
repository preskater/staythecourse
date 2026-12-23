import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Workspace isolation (M7-04), one read and one write per module repository.
 *
 * The fake client answers like PostgreSQL would for a foreign workspace: no row, or a
 * write that matched nothing. Each test checks the workspace filter reaches the query
 * and that the repository reports "not found" rather than another workspace's row.
 */
const findFirstMock = vi.fn();
const findManyMock = vi.fn();
const updateManyMock = vi.fn();
const deleteManyMock = vi.fn();
const createMock = vi.fn();
const createValuationMock = vi.fn();
const table = {
  findFirst: findFirstMock,
  findMany: findManyMock,
  updateMany: updateManyMock,
  deleteMany: deleteManyMock,
  create: createMock,
};

const prisma = {
  account: table,
  category: table,
  transaction: table,
  budget: table,
  goal: table,
  goalContribution: table,
  exchangeRateSnapshot: table,
  costEntry: table,
  property: table,
  propertyLoan: table,
  loan: table,
  loanPayment: table,
  propertyValuation: { create: createValuationMock },
  client: table,
  project: table,
  alert: table,
  integrationConnection: table,
  issueSnapshot: table,
  agent: table,
  copilotSeatSnapshot: table,
  copilotUsageDay: table,
  providerInvoice: table,
  // Interactive transactions hand the same fake client back to the callback.
  $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(prisma)),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  createAccount,
  createGoalContribution,
  createTransaction,
  deleteBudget,
  deleteGoal,
  deleteGoalContribution,
  findAccount,
  findGoal,
  listAccountsForManagement,
  listGoals,
  listTransactions,
  updateBudget,
  updateGoal,
  updateTransaction,
} = await import("./budget/repository");
const { createLoan: createPropertyLoan, deleteLoan, findProperty, updateProperty } =
  await import("./real-estate/repository");
const {
  createClient,
  createProject,
  findClient,
  findProject,
  listClients,
  listProjects,
  setClientArchived,
  updateProject,
} = await import("./micro-business/repository");
const { dismissAlert, listAlerts } = await import("./alerts/repository");
const { findConnectionForSync, listIssues } = await import("./integrations/repository");
const { findExchangeRateSnapshotById, readAiCostOverviewLedger, recordExchangeRate } =
  await import("./ai-costs/repository");
const { findAgent, updateAgentDetails } = await import("./agents/repository");
const {
  createLoan,
  createLoanPayment,
  deleteLoanPayment,
  findLoan: findRegistryLoan,
  findLoanPayment,
  listLoans: listRegistryLoans,
  listLoansForExport,
  listAffordabilityTransactions,
  listLoanPayments,
  listLoanPaymentCandidates,
  listPropertyLoans,
  listSelectableLoans,
  listWorkspaceLoanPayments,
  setLoanArchived,
  updateLoan: updateRegistryLoan,
} = await import("./loans/repository");
const { readCopilotOverview } = await import("./ai-costs/copilot.repository");
const { createProviderInvoice, deleteProviderInvoice, InvalidInvoiceError } = await import(
  "./ai-costs/invoice.repository"
);

const FOREIGN = "ws-someone-else";

/** The viewer of a repository call: the workspace and the member asking. */
const VIEWER = (workspaceId: string) => ({ workspaceId, userId: "user-1" });

beforeEach(() => {
  findFirstMock.mockReset().mockResolvedValue(null);
  findManyMock.mockReset().mockResolvedValue([]);
  updateManyMock.mockReset().mockResolvedValue({ count: 0 });
  deleteManyMock.mockReset().mockResolvedValue({ count: 0 });
  createMock.mockReset().mockResolvedValue({ id: "account-1" });
  createValuationMock.mockReset().mockResolvedValue({ id: "valuation-1" });
});

function where(mock: ReturnType<typeof vi.fn>) {
  return (mock.mock.calls[0][0] as { where: unknown }).where;
}

/** The filter of the most recent query, for tests that issue more than one. */
function lastWhere(mock: ReturnType<typeof vi.fn>) {
  return (mock.mock.calls.at(-1)?.[0] as { where: unknown }).where;
}

describe("budget", () => {
  it("reads a foreign workspace's account as not found", async () => {
    expect(await findAccount(VIEWER(FOREIGN), "account-1")).toBeNull();
    expect(where(findFirstMock)).toMatchObject({ id: "account-1", workspaceId: FOREIGN, OR: expect.any(Array) });
  });

  it("writes a new account into the given workspace only", async () => {
    await createAccount({
      workspaceId: "ws-1",
      userId: "user-1",
      scope: "PRIVATE",
      name: " Courant ",
      type: "CHECKING",
      currency: "EUR",
      lowBalanceThreshold: null,
    });

    expect(createMock.mock.calls[0][0]).toMatchObject({ data: { workspaceId: "ws-1", name: "Courant" } });
  });
});

describe("real-estate", () => {
  it("reads a foreign workspace's property as not found", async () => {
    expect(await findProperty(FOREIGN, "property-1")).toBeNull();
    expect(where(findFirstMock)).toEqual({ id: "property-1", workspaceId: FOREIGN });
  });

  it("refuses to update or delete through a foreign workspace", async () => {
    const write = {
      name: "Appartement",
      address: null,
      occupancy: "VACANT",
      currency: "EUR",
      purchaseDate: null,
      purchasePrice: null,
      estimatedValue: new Decimal("250000.00"),
      estimatedValueAsOf: new Date("2026-01-01T00:00:00.000Z"),
      targetGainRate: new Decimal(10),
      notes: null,
    } as const;

    expect(await updateProperty(FOREIGN, "property-1", write)).toBe(false);
    expect(where(updateManyMock)).toEqual({ id: "property-1", workspaceId: FOREIGN });
    // A rejected update must not leave a valuation behind either.
    expect(createValuationMock).not.toHaveBeenCalled();

    expect(await deleteLoan(FOREIGN, "loan-1")).toBe(false);
    // Property loans live in the unified registry since M21-06: the delete gesture
    // archives a workspace-scoped property-backed loan, never a hard delete.
    expect(lastWhere(updateManyMock)).toEqual({
      id: "loan-1",
      workspaceId: FOREIGN,
      propertyId: { not: null },
      archivedAt: null,
    });
    expect(updateManyMock.mock.calls.at(-1)?.[0]).toMatchObject({
      data: { archivedAt: expect.any(Date) },
    });
  });

  it("writes a property loan into the registry with the legacy fields mapped", async () => {
    createMock.mockResolvedValue({ id: "loan-1" });

    await createPropertyLoan(
      "ws-1",
      {
        propertyId: "property-1",
        label: "Crédit de test",
        currency: "EUR",
        initialPrincipal: new Decimal("250000.00"),
        outstandingBalance: null,
        balanceAsOf: null,
        interestRate: new Decimal("3.45"),
        termMonths: 240,
        paymentAmount: new Decimal("1250.00"),
        insuranceAmount: new Decimal("45.00"),
        startDate: null,
        endDate: null,
        notes: null,
      },
      "user-1",
    );

    expect(createMock.mock.calls[0][0].data).toMatchObject({
      workspaceId: "ws-1",
      userId: "user-1",
      propertyId: "property-1",
      purpose: "REAL_ESTATE_INVESTMENT",
      annualRate: "3.4500",
      recordedPaymentAmount: "1250.00",
      recordedInsuranceAmount: "45.00",
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: "45.00",
      firstDueDate: null,
    });
  });
});

describe("micro-business", () => {
  const projectWrite = {
    name: "Refonte",
    billingReference: null,
    clientId: null,
    billingModel: "INTERNAL",
    status: "ACTIVE",
    currency: "EUR",
    startDate: null,
    endDate: null,
    notes: null,
  } as const;

  it("lists only the workspace's clients and projects", async () => {
    await listClients("ws-1");
    expect(where(findManyMock)).toEqual({ workspaceId: "ws-1" });

    await listProjects("ws-1");
    expect(where(findManyMock)).toEqual({ workspaceId: "ws-1" });
  });

  it("reads a foreign workspace's client or project as not found", async () => {
    expect(await findClient(FOREIGN, "client-1")).toBeNull();
    expect(where(findFirstMock)).toEqual({ id: "client-1", workspaceId: FOREIGN });

    expect(await findProject(FOREIGN, "project-1")).toBeNull();
    expect(lastWhere(findFirstMock)).toEqual({ id: "project-1", workspaceId: FOREIGN });
  });

  it("writes a client into the given workspace only", async () => {
    await createClient({
      workspaceId: "ws-1",
      name: " Studio ",
      contactName: null,
      email: null,
      notes: null,
      legalId: null,
      addressLine1: null,
      addressLine2: null,
      postalCode: null,
      city: null,
      country: null,
      vatNumber: null,
    });

    expect(createMock.mock.calls[0][0]).toMatchObject({
      data: { workspaceId: "ws-1", name: "Studio" },
    });
  });

  it("refuses to archive a foreign client", async () => {
    expect(await setClientArchived(FOREIGN, "client-1", true)).toBe(false);
    expect(where(updateManyMock)).toEqual({ id: "client-1", workspaceId: FOREIGN });
  });

  it("never links a project to a client from another workspace", async () => {
    // The fake client answers like PostgreSQL: no client row in this workspace.
    expect(await createProject({ workspaceId: "ws-1", ...projectWrite, clientId: "client-foreign" })).toBeNull();
    expect(where(findFirstMock)).toEqual({ id: "client-foreign", workspaceId: "ws-1" });
    expect(createMock).not.toHaveBeenCalled();

    expect(await updateProject(FOREIGN, "project-1", { ...projectWrite, clientId: "client-foreign" })).toBe(false);
    expect(lastWhere(findFirstMock)).toEqual({ id: "client-foreign", workspaceId: FOREIGN });
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("scopes a project write by the workspace, archived state included", async () => {
    expect(await updateProject(FOREIGN, "project-1", projectWrite)).toBe(false);
    expect(where(updateManyMock)).toEqual({ id: "project-1", workspaceId: FOREIGN });
  });
});

describe("alerts", () => {
  it("lists only the workspace's alerts and cannot dismiss a foreign one", async () => {
    await listAlerts(VIEWER("ws-1"));
    expect(where(findManyMock)).toMatchObject({ workspaceId: "ws-1", userId: "user-1" });

    expect(await dismissAlert(VIEWER(FOREIGN), "alert-1", new Date())).toBe(false);
    expect(where(updateManyMock)).toMatchObject({ id: "alert-1", workspaceId: FOREIGN });
  });
});

describe("integrations", () => {
  it("never decrypts a foreign workspace's connection", async () => {
    expect(await findConnectionForSync(FOREIGN, "connection-1")).toBeNull();
    expect(where(findFirstMock)).toEqual({ id: "connection-1", workspaceId: FOREIGN });
  });

  it("scopes snapshots through their connection", async () => {
    await listIssues("ws-1");
    expect(where(findManyMock)).toMatchObject({ connection: { workspaceId: "ws-1" } });
  });
});

describe("ai-costs", () => {
  it("reads the overview from the given workspace only", async () => {
    await readAiCostOverviewLedger("ws-1", new Date("2026-11-01"), new Date("2026-12-01"));
    for (const call of findManyMock.mock.calls) {
      expect((call[0] as { where: unknown }).where).toMatchObject({ workspaceId: "ws-1" });
    }
    expect(findManyMock).toHaveBeenCalledTimes(2);
  });

  it("reads a foreign workspace's exchange rate as not found", async () => {
    expect(await findExchangeRateSnapshotById(FOREIGN, "rate-1")).toBeNull();
    expect(where(findFirstMock)).toEqual({ id: "rate-1", workspaceId: FOREIGN });
  });

  it("writes a rate into the given workspace only", async () => {
    createMock.mockResolvedValueOnce({
      id: "rate-1",
      baseCurrency: "USD",
      quoteCurrency: "EUR",
      rate: new Decimal("0.92"),
      rateDate: new Date("2026-10-28T00:00:00.000Z"),
      source: { kind: "manual", enteredBy: "user-1", capturedAt: "2026-10-28T12:00:00.000Z" },
      recordedAt: new Date("2026-10-28T12:00:00.000Z"),
    });

    await recordExchangeRate({
      workspaceId: "ws-1",
      baseCurrency: "USD",
      quoteCurrency: "EUR",
      rate: "0.92",
      rateDate: "2026-10-28",
      source: { kind: "manual", enteredBy: "user-1" },
      recordedAt: "2026-10-28T12:00:00.000Z",
    });

    expect(createMock.mock.calls[0][0]).toMatchObject({
      data: { workspaceId: "ws-1", baseCurrency: "USD", quoteCurrency: "EUR" },
    });
  });

  it("never deletes another workspace's invoice", async () => {
    deleteManyMock.mockResolvedValueOnce({ count: 0 });
    expect(await deleteProviderInvoice(FOREIGN, "invoice-1")).toBe(false);
    expect(where(deleteManyMock)).toEqual({ id: "invoice-1", workspaceId: FOREIGN });
  });

  it("refuses an invoice citing another workspace's rate, before any write", async () => {
    findFirstMock.mockResolvedValueOnce(null);
    await expect(
      createProviderInvoice("ws-1", {
        provider: "OPENAI",
        number: "INV-001",
        periodStart: new Date("2026-10-01"),
        periodEnd: new Date("2026-10-31"),
        issuedOn: new Date("2026-11-02"),
        currency: "EUR",
        total: new Decimal("10"),
        exchangeRateSnapshotId: "foreign-rate",
        notes: null,
        lines: [{ label: "Usage", amount: new Decimal("10"), category: "USAGE" }],
      }),
    ).rejects.toBeInstanceOf(InvalidInvoiceError);
    expect(where(findFirstMock)).toEqual({ id: "foreign-rate", workspaceId: "ws-1" });
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe("copilot", () => {
  it("reads seats and activity from the given workspace only", async () => {
    findManyMock.mockResolvedValue([]);
    expect(await readCopilotOverview(FOREIGN)).toEqual({ seats: [], days: [] });
    for (const call of findManyMock.mock.calls) {
      expect((call[0] as { where: unknown }).where).toEqual({ workspaceId: FOREIGN });
    }
  });
});

describe("loans", () => {
  const loanWrite = {
    label: "Prêt auto",
    lender: "Banque",
    notes: null,
    purpose: "VEHICLE",
    currency: "EUR",
    initialPrincipal: new Decimal("25000.00"),
    annualRate: new Decimal("3.45"),
    termMonths: 60,
    startDate: null,
    firstDueDate: null,
    paymentDay: 5,
    interestOnlyMonths: 0,
    insuranceMode: "NONE",
    insuranceMonthlyAmount: null,
    insuranceRate: null,
    fees: null,
    propertyId: null,
    outstandingBalance: null,
    balanceAsOf: null,
  } as const;

  it("lists only the workspace's loans, with and without archived rows", async () => {
    await listRegistryLoans("ws-1");
    expect(where(findManyMock)).toEqual({ workspaceId: "ws-1" });

    await listSelectableLoans("ws-1");
    expect(lastWhere(findManyMock)).toEqual({ workspaceId: "ws-1", archivedAt: null });
  });

  it("reads a foreign workspace's loan as not found", async () => {
    expect(await findRegistryLoan(FOREIGN, "loan-1")).toBeNull();
    expect(where(findFirstMock)).toEqual({ id: "loan-1", workspaceId: FOREIGN });
  });

  it("writes a new loan into the given workspace only", async () => {
    await createLoan({ workspaceId: "ws-1", userId: "user-1", ...loanWrite });

    expect(createMock.mock.calls[0][0]).toMatchObject({
      data: {
        workspaceId: "ws-1",
        userId: "user-1",
        initialPrincipal: "25000.00",
        annualRate: "3.4500",
      },
    });
  });

  it("refuses to update or archive through a foreign workspace", async () => {
    expect(await updateRegistryLoan(FOREIGN, "loan-1", loanWrite)).toBe(false);
    expect(where(updateManyMock)).toEqual({
      id: "loan-1",
      workspaceId: FOREIGN,
      archivedAt: null,
    });

    expect(await setLoanArchived(FOREIGN, "loan-1", true)).toBe(false);
    expect(lastWhere(updateManyMock)).toEqual({ id: "loan-1", workspaceId: FOREIGN });  });

  it("lists only the workspace's loans for export, optionally windowed and bounded", async () => {
    await listLoansForExport("ws-1");
    expect(where(findManyMock)).toEqual({ workspaceId: "ws-1" });
    expect(findManyMock.mock.calls[0][0]).toMatchObject({
      orderBy: [
        { archivedAt: { sort: "asc", nulls: "first" } },
        { label: "asc" },
        { id: "asc" },
      ],
    });

    await listLoansForExport("ws-1", {
      from: new Date(Date.UTC(2026, 0, 1)),
      to: new Date(Date.UTC(2027, 0, 1)),
      take: 10_001,
    });
    expect(lastWhere(findManyMock)).toEqual({
      workspaceId: "ws-1",
      startDate: {
        gte: new Date(Date.UTC(2026, 0, 1)),
        lt: new Date(Date.UTC(2027, 0, 1)),
      },
    });
    expect(findManyMock.mock.calls.at(-1)?.[0]).toMatchObject({ take: 10_001 });
  });

  it("lists only non-archived property-backed loans, optionally for one property", async () => {
    expect(await listPropertyLoans("ws-1")).toEqual([]);
    expect(where(findManyMock)).toEqual({
      workspaceId: "ws-1",
      archivedAt: null,
      propertyId: { not: null },
    });

    expect(await listPropertyLoans("ws-1", { propertyId: "property-1" })).toEqual([]);
    expect(lastWhere(findManyMock)).toEqual({
      workspaceId: "ws-1",
      archivedAt: null,
      propertyId: "property-1",
    });
  });
});

describe("loan payment links", () => {
  const ALICE = { workspaceId: "ws-1", userId: "user-a" };
  const VISIBLE = {
    OR: [{ scope: { in: ["SHARED", "READ_ONLY"] } }, { userId: "user-a" }],
  };
  const TRANSACTION_SCOPED = {
    workspaceId: "ws-1",
    AND: [VISIBLE, { account: VISIBLE }],
  };

  it("lists only links whose loan is in the viewer's workspace and whose transaction is visible", async () => {
    await listLoanPayments(ALICE, "loan-1");
    expect(where(findManyMock)).toEqual({
      loanId: "loan-1",
      loan: { workspaceId: "ws-1" },
      transaction: TRANSACTION_SCOPED,
    });

    await listWorkspaceLoanPayments(ALICE);
    expect(lastWhere(findManyMock)).toEqual({
      loan: { workspaceId: "ws-1" },
      transaction: TRANSACTION_SCOPED,
    });
  });

  it("reads a foreign or invisible link as not found", async () => {
    expect(await findLoanPayment(ALICE, "loan-1", "payment-1")).toBeNull();
    expect(where(findFirstMock)).toEqual({
      id: "payment-1",
      loanId: "loan-1",
      loan: { workspaceId: "ws-1" },
      transaction: TRANSACTION_SCOPED,
    });
  });

  it("detaches a link only inside the workspace, a visible transaction and a non-archived loan", async () => {
    deleteManyMock.mockResolvedValue({ count: 0 });

    expect(await deleteLoanPayment(ALICE, { loanId: "loan-1", paymentId: "payment-1" })).toBe(
      false,
    );
    expect(where(deleteManyMock)).toEqual({
      id: "payment-1",
      loanId: "loan-1",
      loan: { workspaceId: "ws-1", archivedAt: null },
      transaction: TRANSACTION_SCOPED,
    });
  });

  it("records a link with identifiers only", async () => {
    createMock.mockResolvedValue({ id: "payment-1" });

    await createLoanPayment({ loanId: "loan-1", transactionId: "tx-1", periodIndex: 2 });

    expect(createMock.mock.calls[0][0]).toEqual({
      data: { loanId: "loan-1", transactionId: "tx-1", periodIndex: 2 },
      select: { id: true },
    });
  });

  it("filters payment candidates by workspace, visibility, currency, outflow, window and unlinked state", async () => {
    findManyMock.mockResolvedValue([]);
    const from = new Date(Date.UTC(2026, 0, 1));
    const to = new Date(Date.UTC(2026, 1, 1));

    await listLoanPaymentCandidates(ALICE, {
      currency: "EUR",
      from,
      to,
      includeTransfers: false,
    });
    expect(where(findManyMock)).toEqual({
      workspaceId: "ws-1",
      AND: [VISIBLE, { account: VISIBLE }],
      currency: "EUR",
      amount: { lt: 0 },
      operationDate: { gte: from, lte: to },
      type: { not: "TRANSFER" },
      loanPayment: { is: null },
    });

    await listLoanPaymentCandidates(ALICE, {
      currency: "EUR",
      from,
      to,
      includeTransfers: true,
    });
    expect(lastWhere(findManyMock)).not.toHaveProperty("type");
  });

  it("filters affordability transactions by workspace, visibility, currency, window, transfers and loan links", async () => {
    findManyMock.mockResolvedValue([]);
    const from = new Date(Date.UTC(2026, 8, 1));
    const to = new Date(Date.UTC(2026, 11, 1));

    expect(await listAffordabilityTransactions(ALICE, { currency: "EUR", from, to })).toEqual([]);
    expect(where(findManyMock)).toEqual({
      workspaceId: "ws-1",
      AND: [VISIBLE, { account: VISIBLE }],
      currency: "EUR",
      operationDate: { gte: from, lt: to },
      transferGroupId: null,
      loanPayment: { is: null },
    });
    expect((findManyMock.mock.calls[0][0] as { select: unknown }).select).toEqual({
      type: true,
      amount: true,
      currency: true,
      operationDate: true,
      transferGroupId: true,
    });
  });
});

describe("agents", () => {
  it("reads a foreign workspace's agent as not found", async () => {
    findFirstMock.mockResolvedValueOnce(null);
    expect(await findAgent(FOREIGN, "agent-1")).toBeNull();
    expect(where(findFirstMock)).toEqual({ id: "agent-1", workspaceId: FOREIGN });
  });

  it("never renames another workspace's agent", async () => {
    updateManyMock.mockResolvedValueOnce({ count: 0 });
    expect(await updateAgentDetails(FOREIGN, "agent-1", { name: "x" })).toBe(false);
    expect(where(updateManyMock)).toEqual({ id: "agent-1", workspaceId: FOREIGN });
  });
});

/**
 * M8-02 record scopes, one read and one write per scoped entity.
 *
 * The fake client answers as PostgreSQL would for a row the viewer may not see: no row,
 * or a write that matched nothing. Each test checks the visibility filter reaches the
 * query, so a repository function that forgets it fails here rather than in production.
 */
describe("record scopes", () => {
  const ALICE = { workspaceId: "ws-1", userId: "user-a" };
  const VISIBLE = {
    OR: [{ scope: { in: ["SHARED", "READ_ONLY"] } }, { userId: "user-a" }],
  };
  const WRITABLE = { OR: [{ scope: "SHARED" }, { userId: "user-a" }] };

  it("filters an account read by its scope", async () => {
    await listAccountsForManagement(ALICE);

    expect(where(findManyMock)).toEqual({ workspaceId: "ws-1", ...VISIBLE });
  });

  it("filters a transaction read by its own scope and its account's", async () => {
    await listTransactions(ALICE);

    expect(where(findManyMock)).toMatchObject({
      workspaceId: "ws-1",
      AND: [VISIBLE, { account: VISIBLE }],
    });
  });

  it("reads a private row of another member as not found", async () => {
    findFirstMock.mockResolvedValue(null);

    expect(await findGoal(ALICE, "goal-private")).toBeNull();
    expect(where(findFirstMock)).toEqual({
      id: "goal-private",
      workspaceId: "ws-1",
      ...VISIBLE,
    });
  });

  it("refuses a forged transaction edition: the writable filter matches nothing", async () => {
    updateManyMock.mockResolvedValue({ count: 0 });

    const updated = await updateTransaction(ALICE, "tx-read-only", {
      accountId: "account-1",
      categoryId: null,
      type: "EXPENSE",
      label: "Forgée",
      amount: new Decimal("-10"),
      currency: "EUR",
      operationDate: new Date("2026-11-01T00:00:00.000Z"),
      notes: null,
    });

    expect(updated).toBe(false);
    expect(where(updateManyMock)).toMatchObject({
      id: "tx-read-only",
      workspaceId: "ws-1",
      ...WRITABLE,
    });
  });

  it("refuses a forged budget edition and deletion", async () => {
    updateManyMock.mockResolvedValue({ count: 0 });
    deleteManyMock.mockResolvedValue({ count: 0 });

    const updated = await updateBudget(ALICE, "budget-read-only", {
      categoryId: "category-1",
      year: 2026,
      month: 11,
      currency: "EUR",
      amount: new Decimal("100"),
    });
    expect(updated).toBe(false);
    expect(where(updateManyMock)).toMatchObject({ id: "budget-read-only", ...WRITABLE });

    expect(await deleteBudget(ALICE, "budget-read-only")).toBe(false);
    expect(where(deleteManyMock)).toMatchObject({ id: "budget-read-only", ...WRITABLE });
  });

  it("refuses a forged goal edition and deletion", async () => {
    updateManyMock.mockResolvedValue({ count: 0 });
    deleteManyMock.mockResolvedValue({ count: 0 });

    const updated = await updateGoal(ALICE, "goal-read-only", {
      name: "Forgé",
      targetAmount: new Decimal("10"),
      currency: "EUR",
      targetDate: new Date("2027-01-01T00:00:00.000Z"),
      status: "ACTIVE",
      currentAmount: null,
      accountId: null,
    });
    expect(updated).toBe(false);
    expect(where(updateManyMock)).toMatchObject({ id: "goal-read-only", ...WRITABLE });

    expect(await deleteGoal(ALICE, "goal-read-only")).toBe(false);
    expect(where(deleteManyMock)).toMatchObject({ id: "goal-read-only", ...WRITABLE });
  });

  it("scopes a goal contribution through its goal", async () => {
    deleteManyMock.mockResolvedValue({ count: 0 });

    expect(await deleteGoalContribution(ALICE, "contribution-1")).toBe(false);
    expect(where(deleteManyMock)).toEqual({
      id: "contribution-1",
      workspaceId: "ws-1",
      goal: WRITABLE,
    });
  });

  it("records the creator on a new goal contribution", async () => {
    await createGoalContribution({
      workspaceId: "ws-1",
      userId: "user-a",
      goalId: "goal-1",
      amount: new Decimal("25"),
      date: new Date("2026-11-01T00:00:00.000Z"),
      note: null,
    });

    expect(createMock.mock.calls[0][0]).toMatchObject({
      data: { workspaceId: "ws-1", userId: "user-a", goalId: "goal-1" },
    });
  });

  it("records the creator and the scope on a new transaction", async () => {
    await createTransaction({
      workspaceId: "ws-1",
      userId: "user-a",
      scope: "READ_ONLY",
      accountId: "account-1",
      categoryId: null,
      type: "EXPENSE",
      label: " Ligne ",
      amount: new Decimal("-10"),
      currency: "EUR",
      operationDate: new Date("2026-11-01T00:00:00.000Z"),
      notes: null,
    });

    expect(createMock.mock.calls[0][0]).toMatchObject({
      data: {
        workspaceId: "ws-1",
        userId: "user-a",
        scope: "READ_ONLY",
        label: "Ligne",
      },
    });
  });

  it("lists only the goals the viewer may read", async () => {
    await listGoals(ALICE);

    expect(where(findManyMock)).toMatchObject({ workspaceId: "ws-1", ...VISIBLE });
  });
});
