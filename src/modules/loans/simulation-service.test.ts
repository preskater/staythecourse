import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  loanSimulationInputSchema,
  type ValidatedLoanSimulationInput,
} from "./simulation";

const findPropertyMock = vi.fn();

vi.mock("@/modules/real-estate/repository", () => ({
  findProperty: (...args: unknown[]) => findPropertyMock(...args),
}));

const { runLoanSimulation } = await import("./simulation-service");

/** Fictitious values only; the reference fixture of M21-02. */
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
  lender: "Banque de test",
  purpose: "MORTGAGE",
  propertyId: "",
};

function validated(overrides: Record<string, unknown> = {}): ValidatedLoanSimulationInput {
  const parsed = loanSimulationInputSchema.safeParse({ ...VALID, ...overrides });
  if (!parsed.success) {
    throw new Error(`fixture invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}

beforeEach(() => {
  vi.clearAllMocks();
  findPropertyMock.mockResolvedValue({ id: "property-1", name: "Bien de test" });
});

describe("runLoanSimulation", () => {
  it("returns the reference fixture to the cent without touching the database", async () => {
    const outcome = await runLoanSimulation({
      workspaceId: "ws-1",
      canLinkProperty: true,
      values: validated(),
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }

    expect(outcome.schedule.totals.monthlyPayment.toFixed(2)).toBe("1154.79");
    expect(outcome.schedule.totals.totalInterest.toFixed(2)).toBe("77148.73");
    expect(outcome.schedule.periods).toHaveLength(240);
    expect(outcome.schedule.periods[239].closingBalance.toFixed(2)).toBe("0.00");
    expect(outcome.prefill.firstDueDate).toBe("2026-02-05");
    expect(outcome.prefill.id).toBe("");
    expect(findPropertyMock).not.toHaveBeenCalled();
  });

  it("refuses a property link when the real-estate module is inactive or the property is foreign", async () => {
    const inactive = await runLoanSimulation({
      workspaceId: "ws-1",
      canLinkProperty: false,
      values: validated({ propertyId: "property-1" }),
    });
    expect(inactive).toMatchObject({ ok: false, field: "propertyId" });
    expect(!inactive.ok && inactive.message).toMatch(/Immobilier/);
    expect(findPropertyMock).not.toHaveBeenCalled();

    findPropertyMock.mockResolvedValue(null);
    const foreign = await runLoanSimulation({
      workspaceId: "ws-1",
      canLinkProperty: true,
      values: validated({ propertyId: "property-foreign" }),
    });
    expect(foreign).toMatchObject({ ok: false, field: "propertyId" });
    expect(!foreign.ok && foreign.message).toMatch(/introuvable/i);
    expect(findPropertyMock).toHaveBeenCalledWith("ws-1", "property-foreign");
  });

  it("accepts a property re-read in the session's workspace", async () => {
    const outcome = await runLoanSimulation({
      workspaceId: "ws-1",
      canLinkProperty: true,
      values: validated({ propertyId: "property-1" }),
    });

    expect(outcome.ok).toBe(true);
    expect(findPropertyMock).toHaveBeenCalledWith("ws-1", "property-1");
    if (outcome.ok) {
      expect(outcome.prefill.propertyId).toBe("property-1");
    }
  });

  it("maps an engine rejection back to the form field", async () => {
    const outcome = await runLoanSimulation({
      workspaceId: "ws-1",
      canLinkProperty: true,
      values: { ...validated(), termValue: 601 },
    });

    expect(outcome).toMatchObject({ ok: false, field: "termValue" });
    expect(!outcome.ok && outcome.message.length).toBeGreaterThan(0);
  });
});
