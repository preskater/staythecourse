import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";

const readCoverageRunsMock = vi.fn();
const readProfitabilityInputsMock = vi.fn();

class FakeProfitabilityTooLarge extends Error {}

vi.mock("./coverage.repository", () => ({
  readCoverageRuns: (...args: unknown[]) => readCoverageRunsMock(...args),
}));
vi.mock("@/modules/profitability/repository", () => ({
  readProfitabilityInputs: (...args: unknown[]) => readProfitabilityInputsMock(...args),
  ProfitabilityInputTooLargeError: FakeProfitabilityTooLarge,
}));

const { getAgentCostCoverage } = await import("./coverage.service");

const AS_OF = parseDateOnly("2026-06-30");
const sessionAs = (role: string, modules: string[] = ["agents", "micro-business"]) =>
  ({
    workspace: { id: "ws-1", role, modules, name: "Entreprise", kind: "COMPANY" },
  }) as never;

const runWithCost = {
  runId: "run-1",
  outcome: "ACCEPTED",
  costs: [
    {
      id: "entry-1",
      amount: new Decimal("100.00"),
      currency: "EUR",
      periodStart: parseDateOnly("2026-05-01"),
      projectId: "P1",
      allocations: [],
    },
  ],
  pullRequestIds: ["pr-1"],
  mergedPullRequestIds: ["pr-1"],
  reworkSignals: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  readCoverageRunsMock.mockResolvedValue({ runs: [runWithCost], truncated: false });
  readProfitabilityInputsMock.mockResolvedValue({
    projects: [{ id: "P1", name: "Refonte" }],
    revenueDocuments: [
      {
        projectId: "P1",
        currency: "EUR",
        kind: "INVOICE",
        amount: new Decimal("500.00"),
        issuedOn: parseDateOnly("2026-05-01"),
        recognizedOn: null,
        recognizedAmount: null,
      },
    ],
    costEntries: [],
  });
});

describe("getAgentCostCoverage", () => {
  it.each(["ADMIN", "MEMBER", "VIEWER"])(
    "returns null for %s before any read: costs and revenue are confidential",
    async (role) => {
      expect(await getAgentCostCoverage(sessionAs(role), { asOf: AS_OF })).toBeNull();
      expect(readCoverageRunsMock).not.toHaveBeenCalled();
      expect(readProfitabilityInputsMock).not.toHaveBeenCalled();
    },
  );

  it("computes coverage and the other metrics for the owner when micro-business is active", async () => {
    const result = await getAgentCostCoverage(sessionAs("OWNER"), { asOf: AS_OF });

    expect(readCoverageRunsMock).toHaveBeenCalledWith("ws-1");
    expect(readProfitabilityInputsMock).toHaveBeenCalledWith("ws-1", { from: null, to: AS_OF });
    expect(result?.revenueState).toBe("ok");
    expect(result?.report.revenueAvailable).toBe(true);
    expect(result?.report.spend[0].attributedCost.toFixed(2)).toBe("100.00");
    expect(result?.report.coverage[0]).toMatchObject({ currency: "EUR", sample: 1, state: "insufficient" });
  });

  it("skips the revenue read when micro-business is inactive, keeping the other metrics", async () => {
    const result = await getAgentCostCoverage(sessionAs("OWNER", ["agents"]), { asOf: AS_OF });

    expect(readProfitabilityInputsMock).not.toHaveBeenCalled();
    expect(result?.revenueState).toBe("module-inactive");
    expect(result?.report.revenueAvailable).toBe(false);
    expect(result?.report.coverage).toEqual([]);
    expect(result?.report.costPerAcceptedTask[0].totalCost.toFixed(2)).toBe("100.00");
  });

  it("hides coverage honestly when the revenue read exceeds its bound", async () => {
    readProfitabilityInputsMock.mockRejectedValue(new FakeProfitabilityTooLarge());

    const result = await getAgentCostCoverage(sessionAs("OWNER"), { asOf: AS_OF });

    expect(result?.revenueState).toBe("too-large");
    expect(result?.report.revenueAvailable).toBe(false);
    expect(result?.report.coverage).toEqual([]);
    expect(result?.report.spend[0].attributedCost.toFixed(2)).toBe("100.00");
  });

  it("propagates the run-read truncation flag", async () => {
    readCoverageRunsMock.mockResolvedValue({ runs: [runWithCost], truncated: true });
    const result = await getAgentCostCoverage(sessionAs("OWNER"), { asOf: AS_OF });
    expect(result?.report.truncated).toBe(true);
  });
});
