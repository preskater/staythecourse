import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Currency } from "@/lib/money";
import type { TransactionType } from "@/modules/budget/domain";
import { amortiseLoan } from "./amortisation";
import type { LoanSummary } from "./domain";
import { loanSimulationInputSchema, toLoanTerms } from "./simulation";

const listLoansMock = vi.fn();
const listAffordabilityTransactionsMock = vi.fn();

vi.mock("./repository", () => ({
  listLoans: (...args: unknown[]) => listLoansMock(...args),
  listAffordabilityTransactions: (...args: unknown[]) =>
    listAffordabilityTransactionsMock(...args),
}));

const { runLoanAffordability } = await import("./affordability-service");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };
const NOW = new Date(Date.UTC(2026, 11, 22));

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

function newLoan(overrides: Record<string, unknown> = {}) {
  const parsed = loanSimulationInputSchema.safeParse({
    ...VALID_SIMULATION,
    ...overrides,
  });
  if (!parsed.success) {
    throw new Error(`fixture invalid: ${parsed.error.message}`);
  }
  const terms = toLoanTerms(parsed.data);
  return { terms, schedule: amortiseLoan(terms) };
}

function transaction(
  monthOffset: number,
  type: TransactionType,
  amount: string,
  currency: Currency = "EUR",
) {
  return {
    type,
    amount: new Decimal(amount),
    currency,
    operationDate: new Date(Date.UTC(2026, 8 + monthOffset, 15)),
    transferGroupId: null,
  };
}

function completeTransactions(currency: Currency = "EUR") {
  return [0, 1, 2].flatMap((offset) => [
    transaction(offset, "INCOME", "4000.00", currency),
    transaction(offset, "EXPENSE", "-1500.00", currency),
  ]);
}

function loan(overrides: Partial<LoanSummary> = {}): LoanSummary {
  return {
    id: "loan-1",
    label: "Prêt de test",
    lender: null,
    notes: null,
    purpose: "CONSUMER",
    currency: "EUR",
    initialPrincipal: new Decimal("25000.00"),
    annualRate: new Decimal("6.9"),
    termMonths: 60,
    startDate: null,
    firstDueDate: new Date(Date.UTC(2026, 0, 5)),
    paymentDay: 5,
    interestOnlyMonths: 0,
    insuranceMode: "FIXED_MONTHLY",
    insuranceMonthlyAmount: new Decimal("25.00"),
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

beforeEach(() => {
  vi.clearAllMocks();
  listLoansMock.mockResolvedValue([]);
  listAffordabilityTransactionsMock.mockResolvedValue(completeTransactions());
});

describe("runLoanAffordability", () => {
  it("reads the three complete months in the loan currency and returns an acceptable verdict", async () => {
    const { terms, schedule } = newLoan();

    const result = await runLoanAffordability({
      viewer: VIEWER,
      terms,
      schedule,
      now: NOW,
    });

    expect(listAffordabilityTransactionsMock).toHaveBeenCalledWith(VIEWER, {
      currency: "EUR",
      from: new Date(Date.UTC(2026, 8, 1)),
      to: new Date(Date.UTC(2026, 11, 1)),
    });
    expect(listLoansMock).toHaveBeenCalledWith("ws-1");

    expect(result.verdict).toBe("ACCEPTABLE");
    expect(result.window).toEqual({ startKey: "2026-09", endKey: "2026-11" });
    expect(result.inputs.income.value?.toFixed(2)).toBe("4000.00");
    expect(result.inputs.realExpenses.value?.toFixed(2)).toBe("1500.00");
    expect(result.inputs.existingDebtService).toEqual({
      value: new Decimal(0),
      source: "RECORDED",
    });
    expect(result.inputs.newInstalment).toEqual({
      value: new Decimal("1154.79"),
      source: "DERIVED",
    });
    expect(result.debtRatioPercent?.toFixed(2)).toBe("28.87");
    expect(result.remainingToLive?.toFixed(2)).toBe("1345.21");
  });

  it("uses the configured time zone to pick the current month", async () => {
    const { terms, schedule } = newLoan();
    // 23:30 UTC on 30 November is already 1 December in Europe/Paris.
    const lateNovember = new Date(Date.UTC(2026, 10, 30, 23, 30));

    const result = await runLoanAffordability({
      viewer: VIEWER,
      terms,
      schedule,
      now: lateNovember,
    });

    expect(listAffordabilityTransactionsMock).toHaveBeenCalledWith(
      VIEWER,
      expect.objectContaining({
        from: new Date(Date.UTC(2026, 8, 1)),
        to: new Date(Date.UTC(2026, 11, 1)),
      }),
    );
    expect(result.window.endKey).toBe("2026-11");
  });

  it("includes active same-currency loans, skips archived and settled ones and discloses other currencies", async () => {
    const { terms, schedule } = newLoan();
    listLoansMock.mockResolvedValue([
      // Active EUR loan: December 2026 is period 12 of its schedule (493.85 + 25.00).
      loan({ id: "loan-active" }),
      // Settled snapshot: recorded zero, source RECORDED.
      loan({
        id: "loan-settled",
        label: "Prêt soldé",
        outstandingBalance: new Decimal("0.00"),
        balanceAsOf: new Date(Date.UTC(2026, 1, 1)),
      }),
      // Other currency: excluded and disclosed, never converted.
      loan({ id: "loan-usd", label: "Prêt USD", currency: "USD" }),
      // Archived: out of the current debt service even though it has a schedule.
      loan({
        id: "loan-archived",
        label: "Prêt archivé",
        archived: true,
        initialPrincipal: new Decimal("900000.00"),
      }),
    ]);

    const result = await runLoanAffordability({
      viewer: VIEWER,
      terms,
      schedule,
      now: NOW,
    });

    expect(result.inputs.existingDebtService.value?.toFixed(2)).toBe("518.85");
    expect(result.inputs.existingDebtService.source).toBe("DERIVED");
    expect(result.assumptions.join(" ")).toMatch(/1 prêt actif dans une autre devise/);
    expect(result.debtRatioPercent?.toFixed(2)).toBe("41.84");
    expect(result.verdict).toBe("RISKY");
  });

  it("counts a migrated property loan through its recorded payment and insurance", async () => {
    const { terms, schedule } = newLoan();
    listLoansMock.mockResolvedValue([
      loan({
        id: "loan-legacy",
        label: "Prêt immobilier migré",
        annualRate: null,
        termMonths: null,
        firstDueDate: null,
        paymentDay: null,
        insuranceMode: "FIXED_MONTHLY",
        insuranceMonthlyAmount: new Decimal("45.00"),
        recordedPaymentAmount: new Decimal("1250.00"),
        recordedInsuranceAmount: new Decimal("45.00"),
      }),
    ]);

    const result = await runLoanAffordability({
      viewer: VIEWER,
      terms,
      schedule,
      now: NOW,
    });

    expect(result.inputs.existingDebtService).toEqual({
      value: new Decimal("1295.00"),
      source: "RECORDED",
    });
    expect(result.verdict).toBe("RISKY");
  });

  it("returns INSUFFICIENT_DATA when an active loan has no usable terms", async () => {
    const { terms, schedule } = newLoan();
    listLoansMock.mockResolvedValue([
      loan({ id: "loan-no-rate", label: "Prêt sans taux", annualRate: null }),
    ]);

    const result = await runLoanAffordability({
      viewer: VIEWER,
      terms,
      schedule,
      now: NOW,
    });

    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.inputs.existingDebtService).toEqual({ value: null, source: "UNKNOWN" });
    expect(result.missing.join(" ")).toMatch(/Prêt sans taux.*taux annuel/);
  });

  it("adds the first-month insurance to the new instalment", async () => {
    const { terms, schedule } = newLoan({
      initialPrincipal: "25 000,00",
      annualRate: "6,9 %",
      termValue: "60",
      insuranceMode: "FIXED_MONTHLY",
      insuranceMonthlyAmount: "25,00",
      fees: "250,00",
    });

    const result = await runLoanAffordability({
      viewer: VIEWER,
      terms,
      schedule,
      now: NOW,
    });

    expect(result.inputs.newInstalment.value?.toFixed(2)).toBe("518.85");
  });

  it("assesses a non-EUR loan without converting the EUR floor", async () => {
    const { terms, schedule } = newLoan({ currency: "USD" });
    listAffordabilityTransactionsMock.mockResolvedValue(completeTransactions("USD"));

    const result = await runLoanAffordability({
      viewer: VIEWER,
      terms,
      schedule,
      now: NOW,
    });

    expect(listAffordabilityTransactionsMock).toHaveBeenCalledWith(
      VIEWER,
      expect.objectContaining({ currency: "USD" }),
    );
    expect(result.verdict).toBe("INSUFFICIENT_DATA");
    expect(result.thresholds.remainingFloorApplicable).toBe(false);
    expect(result.missing.join(" ")).toMatch(/USD/);
  });
});
