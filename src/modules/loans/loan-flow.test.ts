import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loanInputSchema, type LoanSummary } from "./domain";
import { loanSimulationInputSchema } from "./simulation";
import { loanScheduleFor } from "./reimbursement";
import { buildLoanScheduleCsv } from "./schedule-csv";
import { runLoanAffordability } from "./affordability-service";
import { runLoanSimulation } from "./simulation-service";
import { computeLoanReimbursement } from "./reimbursement";
import { createLoanForWorkspace } from "./service";

const createLoanMock = vi.fn();
const findLoanMock = vi.fn();
const listLoansMock = vi.fn();
const listAffordabilityTransactionsMock = vi.fn();
const findPropertyMock = vi.fn();

vi.mock("./repository", () => ({
  createLoan: (...args: unknown[]) => createLoanMock(...args),
  findLoan: (...args: unknown[]) => findLoanMock(...args),
  listLoans: (...args: unknown[]) => listLoansMock(...args),
  listAffordabilityTransactions: (...args: unknown[]) =>
    listAffordabilityTransactionsMock(...args),
  listLoanPayments: vi.fn(),
  listLoanPaymentCandidates: vi.fn(),
  listWorkspaceLoanPayments: vi.fn(),
  updateLoan: vi.fn(),
}));
vi.mock("@/modules/real-estate/repository", () => ({
  findProperty: (...args: unknown[]) => findPropertyMock(...args),
}));

/**
 * One fictitious loan flow across the real modules with an in-memory repository fake:
 * create → simulate → affordability verdict → link a payment → export the schedule CSV.
 * No test data is real, and no database or network is touched.
 */
const CREATE_FORM = {
  label: "Prêt fictif",
  lender: "Banque fictive",
  notes: "",
  purpose: "VEHICLE",
  currency: "EUR",
  initialPrincipal: "12 000,00",
  annualRate: "3,45 %",
  termMonths: "12",
  startDate: "2026-01-01",
  firstDueDate: "2026-02-05",
  paymentDay: "5",
  interestOnlyMonths: "0",
  insuranceMode: "NONE",
  insuranceMonthlyAmount: "",
  insuranceRate: "",
  fees: "0",
  propertyId: "",
  outstandingBalance: "",
  balanceAsOf: "",
};

const SIMULATION_FORM = {
  initialPrincipal: "12 000,00",
  currency: "EUR",
  annualRate: "3,45 %",
  termValue: "12",
  termUnit: "MONTHS",
  firstDueMonth: "2026-02",
  paymentDay: "5",
  interestOnlyMonths: "0",
  insuranceMode: "NONE",
  insuranceMonthlyAmount: "",
  insuranceRate: "",
  fees: "0",
  lender: "Banque fictive",
  purpose: "VEHICLE",
  propertyId: "",
};

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };

let stored: LoanSummary | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  stored = null;
  findPropertyMock.mockResolvedValue(null);
  findLoanMock.mockResolvedValue(null);
  listLoansMock.mockImplementation(() => Promise.resolve(stored ? [stored] : []));
  listAffordabilityTransactionsMock.mockResolvedValue([]);
  createLoanMock.mockImplementation((input: Record<string, unknown>) => {
    stored = {
      id: "loan-1",
      label: String(input.label),
      lender: (input.lender as string | null) ?? null,
      notes: null,
      purpose: input.purpose as LoanSummary["purpose"],
      currency: input.currency as LoanSummary["currency"],
      initialPrincipal: input.initialPrincipal as Decimal,
      annualRate: input.annualRate as Decimal,
      termMonths: input.termMonths as number,
      startDate: input.startDate as Date,
      firstDueDate: input.firstDueDate as Date,
      paymentDay: input.paymentDay as number,
      interestOnlyMonths: input.interestOnlyMonths as number,
      insuranceMode: input.insuranceMode as LoanSummary["insuranceMode"],
      insuranceMonthlyAmount: input.insuranceMonthlyAmount as Decimal | null,
      insuranceRate: input.insuranceRate as Decimal | null,
      fees: input.fees as Decimal | null,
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
    };
    return Promise.resolve({ id: "loan-1" });
  });
});

describe("loan feature flow (fictitious data, in-memory repository)", () => {
  it("creates, simulates, assesses, reconciles and exports the same loan", async () => {
    // 1. Create the registry loan from validated form values.
    const parsedLoan = loanInputSchema.safeParse(CREATE_FORM);
    expect(parsedLoan.success).toBe(true);
    if (!parsedLoan.success) return;

    const created = await createLoanForWorkspace({
      workspaceId: "ws-1",
      userId: "user-1",
      values: parsedLoan.data,
      canLinkProperty: true,
    });
    expect(created).toEqual({ ok: true, id: "loan-1" });
    expect(stored).not.toBeNull();
    const loan = stored!;

    // 2. Simulate the same terms through the real engine.
    const parsedSimulation = loanSimulationInputSchema.safeParse(SIMULATION_FORM);
    expect(parsedSimulation.success).toBe(true);
    if (!parsedSimulation.success) return;

    const simulation = await runLoanSimulation({
      workspaceId: "ws-1",
      canLinkProperty: true,
      values: parsedSimulation.data,
    });
    expect(simulation.ok).toBe(true);
    if (!simulation.ok) return;

    // 3. Affordability verdict from three complete fictitious budget months.
    const now = new Date(Date.UTC(2026, 5, 15));
    const months = ["2026-03", "2026-04", "2026-05"];
    listAffordabilityTransactionsMock.mockResolvedValue(
      months.flatMap((key) => {
        const [year, month] = key.split("-").map(Number);
        const operationDate = new Date(Date.UTC(year, month - 1, 15));
        return [
          {
            type: "INCOME" as const,
            amount: new Decimal("10000.00"),
            currency: "EUR" as const,
            operationDate,
            transferGroupId: null,
          },
          {
            type: "EXPENSE" as const,
            amount: new Decimal("-2000.00"),
            currency: "EUR" as const,
            operationDate,
            transferGroupId: null,
          },
        ];
      }),
    );

    const affordability = await runLoanAffordability({
      viewer: VIEWER,
      terms: simulation.terms,
      schedule: simulation.schedule,
      now,
    });

    expect(affordability.verdict).toBe("ACCEPTABLE");
    expect(affordability.inputs.income.value?.toFixed(2)).toBe("10000.00");
    expect(affordability.inputs.realExpenses.value?.toFixed(2)).toBe("2000.00");
    expect(affordability.inputs.newInstalment.value?.toFixed(2)).toBe(
      simulation.schedule.totals.monthlyPayment.toFixed(2),
    );

    // 4. Link the first instalment: the stored schedule drives reconciliation.
    const schedule = loanScheduleFor(loan);
    expect(schedule.ok).toBe(true);
    if (!schedule.ok) return;

    expect(schedule.schedule.periods).toHaveLength(12);
    expect(schedule.schedule.periods[0].totalPayment.toFixed(2)).toBe(
      simulation.schedule.periods[0].totalPayment.toFixed(2),
    );

    const firstPeriod = schedule.schedule.periods[0];
    const link = {
      id: "payment-1",
      periodIndex: 0,
      transaction: {
        id: "tx-1",
        label: "Prélèvement fictif",
        amount: firstPeriod.totalPayment.negated(),
        currency: loan.currency,
        operationDate: firstPeriod.dueDate,
        accountId: "account-1",
        accountName: "Compte fictif",
        type: "EXPENSE" as const,
      },
    };
    const reimbursement = computeLoanReimbursement({
      loan,
      schedule: schedule.schedule,
      links: [link],
      today: new Date(Date.UTC(2026, 1, 5)),
    });

    expect(reimbursement.periods[0].status).toBe("PAID");
    expect(reimbursement.periods[1].status).toBe("UPCOMING");
    expect(reimbursement.totals.principalReimbursed.toFixed(2)).toBe(
      firstPeriod.principal.toFixed(2),
    );
    expect(reimbursement.unassignedLinks).toEqual([]);

    // 5. Export the stored schedule as CSV (period rows + TOTAL, no label/lender).
    const exported = buildLoanScheduleCsv(schedule.schedule, { feesKnown: true });
    const lines = exported.csv.split("\r\n");
    expect(exported.rowCount).toBe(12);
    expect(lines).toHaveLength(1 + 12 + 1);
    expect(lines[1]).toMatch(/^1,2026-02-05,12000\.00,/);
    expect(lines[13]).toMatch(/^TOTAL,,,.*,12000\.00,0\.00,/);
    expect(exported.csv).not.toMatch(/Prêt fictif|Banque fictive|Compte fictif/);
  });
});
