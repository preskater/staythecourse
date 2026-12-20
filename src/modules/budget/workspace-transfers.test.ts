import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  WORKSPACE_TRANSFER_FLOWS,
  WORKSPACE_TRANSFER_FLOW_LABELS,
  workspaceTransferDirection,
  workspaceTransferInputSchema,
  workspaceTransferKindsError,
  workspaceTransferSourceSide,
} from "./workspace-transfers";
import { computeMonthlyTotals } from "./totals";

describe("workspace transfer flows", () => {
  it("labels every flow in French", () => {
    expect(
      WORKSPACE_TRANSFER_FLOWS.map((flow) => WORKSPACE_TRANSFER_FLOW_LABELS[flow]),
    ).toEqual(["Rémunération", "Apport", "Remboursement", "Prélèvement"]);
  });

  it("fixes the direction per flow, reimbursement excepted", () => {
    expect(workspaceTransferSourceSide("COMPENSATION")).toBe("COMPANY");
    expect(workspaceTransferSourceSide("WITHDRAWAL")).toBe("COMPANY");
    expect(workspaceTransferSourceSide("CONTRIBUTION")).toBe("PERSONAL");
    expect(workspaceTransferSourceSide("REIMBURSEMENT", "COMPANY_TO_PERSONAL")).toBe(
      "COMPANY",
    );
    expect(workspaceTransferSourceSide("REIMBURSEMENT", "PERSONAL_TO_COMPANY")).toBe(
      "PERSONAL",
    );
    expect(workspaceTransferSourceSide("REIMBURSEMENT")).toBe("COMPANY");
  });

  it("names the direction of a flow from its source side", () => {
    expect(workspaceTransferDirection("COMPENSATION", "COMPANY")).toBe(
      "COMPANY_TO_PERSONAL",
    );
    expect(workspaceTransferDirection("CONTRIBUTION", "PERSONAL")).toBe(
      "PERSONAL_TO_COMPANY",
    );
    expect(workspaceTransferDirection("REIMBURSEMENT", "PERSONAL")).toBe(
      "PERSONAL_TO_COMPANY",
    );
    expect(workspaceTransferDirection("REIMBURSEMENT", "COMPANY")).toBe(
      "COMPANY_TO_PERSONAL",
    );
  });
});

describe("workspaceTransferKindsError", () => {
  it("accepts exactly one company side and one personal or family side", () => {
    expect(workspaceTransferKindsError("COMPANY", "PERSONAL")).toBeNull();
    expect(workspaceTransferKindsError("COMPANY", "FAMILY")).toBeNull();
    expect(workspaceTransferKindsError("PERSONAL", "COMPANY")).toBeNull();
    expect(workspaceTransferKindsError("FAMILY", "COMPANY")).toBeNull();
  });

  it("refuses two companies and two personal/family workspaces", () => {
    const pairs = [
      ["COMPANY", "COMPANY"],
      ["PERSONAL", "PERSONAL"],
      ["FAMILY", "FAMILY"],
      ["PERSONAL", "FAMILY"],
      ["FAMILY", "PERSONAL"],
    ] as const;

    for (const [fromKind, toKind] of pairs) {
      expect(workspaceTransferKindsError(fromKind, toKind)).toMatch(/entreprise/);
    }
  });
});

describe("workspaceTransferInputSchema", () => {
  const valid = {
    flow: "COMPENSATION",
    companyAccountId: "acct-company",
    personalAccountId: "acct-personal",
    amount: "500,00",
    operationDate: "2026-11-20",
    label: "",
    notes: "",
  };

  it("parses a valid payload into an exact decimal and a calendar day", () => {
    const parsed = workspaceTransferInputSchema.parse(valid);

    expect(parsed.amount).toBeInstanceOf(Decimal);
    expect(parsed.amount.toFixed(2)).toBe("500.00");
    expect(parsed.operationDate.toISOString().slice(0, 10)).toBe("2026-11-20");
    expect(parsed.label).toBeNull();
  });

  it("refuses a non-positive amount, the same account, unknown flow and missing reimbursement direction", () => {
    expect(workspaceTransferInputSchema.safeParse({ ...valid, amount: "0" }).success).toBe(
      false,
    );
    expect(
      workspaceTransferInputSchema.safeParse({
        ...valid,
        personalAccountId: valid.companyAccountId,
      }).success,
    ).toBe(false);
    expect(
      workspaceTransferInputSchema.safeParse({ ...valid, flow: "GIFT" }).success,
    ).toBe(false);
    expect(
      workspaceTransferInputSchema.safeParse({ ...valid, flow: "REIMBURSEMENT" }).success,
    ).toBe(false);
  });

  it("accepts a reimbursement once its direction is chosen", () => {
    expect(
      workspaceTransferInputSchema.safeParse({
        ...valid,
        flow: "REIMBURSEMENT",
        direction: "PERSONAL_TO_COMPANY",
      }).success,
    ).toBe(true);
  });
});

describe("workspace transfer totals", () => {
  it("counts each leg once in its own workspace, and the pair nets to zero", () => {
    const amount = new Decimal("500.00");
    const source = computeMonthlyTotals([
      { type: "TRANSFER", amount: amount.negated(), currency: "EUR" },
    ]);
    const destination = computeMonthlyTotals([
      { type: "TRANSFER", amount, currency: "EUR" },
    ]);

    // The company workspace sees only its outgoing leg, the personal one only its incoming leg.
    expect(source.expenses.toFixed(2)).toBe("500.00");
    expect(source.income.toFixed(2)).toBe("0.00");
    expect(source.net.toFixed(2)).toBe("-500.00");
    expect(destination.income.toFixed(2)).toBe("500.00");
    expect(destination.expenses.toFixed(2)).toBe("0.00");
    expect(destination.net.toFixed(2)).toBe("500.00");
    // Each workspace's volume is the leg it holds; nothing is counted twice in one total.
    expect(source.transfers.toFixed(2)).toBe("500.00");
    expect(destination.transfers.toFixed(2)).toBe("500.00");
    expect(source.net.plus(destination.net).toFixed(2)).toBe("0.00");
  });
});
