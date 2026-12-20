import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";

const readForecastInputsMock = vi.fn();
const hasForecastEstimatesMock = vi.fn();
const readProfitabilityInputsMock = vi.fn();
const readReworkSignalCountsMock = vi.fn();
const readAiCostByMonthMock = vi.fn();
const readAcceptanceByMonthMock = vi.fn();
const readWorkspaceModulesMock = vi.fn();

class FakeForecastTooLarge extends Error {}
class FakeProfitabilityTooLarge extends Error {}

vi.mock("@/modules/profitability/forecast.repository", () => ({
  readForecastInputs: (...args: unknown[]) => readForecastInputsMock(...args),
  hasForecastEstimates: (...args: unknown[]) => hasForecastEstimatesMock(...args),
  ForecastInputTooLargeError: FakeForecastTooLarge,
}));
vi.mock("@/modules/profitability/repository", () => ({
  readProfitabilityInputs: (...args: unknown[]) => readProfitabilityInputsMock(...args),
  ProfitabilityInputTooLargeError: FakeProfitabilityTooLarge,
}));
vi.mock("./repository", () => ({
  readWorkspaceModules: (...args: unknown[]) => readWorkspaceModulesMock(...args),
}));
vi.mock("@/modules/agents/alerts.repository", () => ({
  readReworkSignalCounts: (...args: unknown[]) => readReworkSignalCountsMock(...args),
  readAiCostByMonth: (...args: unknown[]) => readAiCostByMonthMock(...args),
  readAcceptanceByMonth: (...args: unknown[]) => readAcceptanceByMonthMock(...args),
}));

const { evaluateMarginRiskCandidates } = await import("./margin-risk");
const { resolveAlertRules } = await import("./domain");

const AS_OF = parseDateOnly("2026-06-30");
const TZ = "Europe/Paris";
const rules = resolveAlertRules([]);
const ruleFor = (kind: (typeof rules)[number]["kind"]) => rules.find((rule) => rule.kind === kind)!;

beforeEach(() => {
  vi.clearAllMocks();
  readWorkspaceModulesMock.mockReset().mockResolvedValue(["micro-business", "agents"]);
  hasForecastEstimatesMock.mockResolvedValue(true);

  // Forecast inputs: cost of 500 on 06-20 (after the 06-15 estimate of 100 remaining),
  // so the implied estimate is 100 while the retained forecast total is 600.
  readForecastInputsMock.mockResolvedValue({
    projects: [
      { id: "P1", name: "Refonte", currency: "EUR", endDate: parseDateOnly("2026-09-30") },
    ],
    revenueDocuments: [],
    costEntries: [
      {
        id: "E1",
        amount: new Decimal("500.00"),
        currency: "EUR",
        periodStart: parseDateOnly("2026-06-20"),
        projectId: "P1",
        allocations: [],
      },
    ],
    estimates: [
      {
        id: "est-1",
        projectId: "P1",
        currency: "EUR",
        amount: new Decimal("100.00"),
        rationale: "Solde",
        recordedOn: parseDateOnly("2026-06-15"),
        createdBy: "owner-1",
        createdAt: parseDateOnly("2026-06-15"),
      },
    ],
    overrides: [],
    subscriptions: [],
    businessExpenses: [],
  });

  // Month-to-date profitability: revenue 800, direct cost 680 -> margin 15 % < 20 %.
  readProfitabilityInputsMock.mockResolvedValue({
    projects: [{ id: "P1", name: "Refonte" }],
    revenueDocuments: [
      {
        projectId: "P1",
        currency: "EUR",
        kind: "INVOICE",
        amount: new Decimal("800.00"),
        issuedOn: parseDateOnly("2026-06-05"),
        recognizedOn: null,
        recognizedAmount: null,
      },
    ],
    costEntries: [
      {
        amount: new Decimal("680.00"),
        currency: "EUR",
        periodStart: parseDateOnly("2026-06-10"),
        projectId: "P1",
        allocations: [],
      },
    ],
  });

  readReworkSignalCountsMock.mockResolvedValue({ current: 6, previous: 4 });

  readAiCostByMonthMock.mockResolvedValue([
    { currency: "EUR", currentCost: new Decimal("120.00"), previousCost: new Decimal("100.00") },
  ]);
  readAcceptanceByMonthMock.mockResolvedValue({
    current: { accepted: 9, known: 20 },
    previous: { accepted: 12, known: 16 },
  });
});

describe("evaluateMarginRiskCandidates", () => {
  it("evaluates the four rules from the workspace's data for the as-of month", async () => {
    const { candidates, unavailable } = await evaluateMarginRiskCandidates("ws-1", {
      asOf: AS_OF,
      timeZone: TZ,
      ruleFor,
    });

    expect(unavailable).toEqual([]);
    expect(candidates.map((candidate) => [candidate.kind, candidate.fingerprint])).toEqual([
      ["PROJECT_BUDGET_OVERRUN", "project-budget-overrun:P1:EUR:2026-06"],
      ["PROJECT_MARGIN_EROSION", "project-margin-erosion:P1:EUR:2026-06"],
      ["GROWING_REWORK", "growing-rework:2026-06"],
      ["AI_COST_ACCEPTANCE_DROP", "ai-cost-acceptance:EUR:2026-06"],
    ]);

    expect(candidates[0].inputs).toMatchObject({
      impliedTotal: "100.00",
      retainedTotal: "600.00",
      overrun: "500.00",
      overrunPercent: "500.0",
      estimateDate: "2026-06-15",
    });
    expect(candidates[1].inputs).toMatchObject({
      revenue: "800.00",
      margin: "120.00",
      marginPercent: "15.0",
      thresholdPercent: "20.0",
    });
    expect(candidates[2].inputs).toMatchObject({
      month: "2026-06",
      previousMonth: "2026-05",
      currentSignals: "6",
      previousSignals: "4",
      growthPercent: "50.0",
    });
    expect(candidates[3].inputs).toMatchObject({
      costGrowthPercent: "20.0",
      currentAcceptancePercent: "45.0",
      previousAcceptancePercent: "75.0",
    });

    expect(readForecastInputsMock).toHaveBeenCalledWith("ws-1", AS_OF);
    expect(readProfitabilityInputsMock).toHaveBeenCalledWith("ws-1", {
      from: new Date("2026-06-01T00:00:00.000Z"),
      to: AS_OF,
    });
    expect(readReworkSignalCountsMock).toHaveBeenCalledWith("ws-1", { asOf: AS_OF, timeZone: TZ });
    expect(readAiCostByMonthMock).toHaveBeenCalledWith("ws-1", {
      asOf: AS_OF,
      previousMonthKey: "2026-05",
    });
    expect(readAcceptanceByMonthMock).toHaveBeenCalledWith("ws-1", { asOf: AS_OF, timeZone: TZ });
  });

  it("reads nothing when the rules are disabled", async () => {
    const disabled = (kind: (typeof rules)[number]["kind"]) => ({ ...ruleFor(kind), enabled: false });
    const { candidates, unavailable } = await evaluateMarginRiskCandidates("ws-1", {
      asOf: AS_OF,
      timeZone: TZ,
      ruleFor: disabled,
    });

    expect(candidates).toEqual([]);
    expect(unavailable).toEqual([]);
    expect(readWorkspaceModulesMock).toHaveBeenCalledWith("ws-1");
    for (const mock of [
      hasForecastEstimatesMock,
      readForecastInputsMock,
      readProfitabilityInputsMock,
      readReworkSignalCountsMock,
      readAiCostByMonthMock,
      readAcceptanceByMonthMock,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("skips the full forecast read when the workspace has no estimate", async () => {
    hasForecastEstimatesMock.mockResolvedValue(false);

    const { candidates, unavailable } = await evaluateMarginRiskCandidates("ws-1", {
      asOf: AS_OF,
      timeZone: TZ,
      ruleFor,
    });

    expect(hasForecastEstimatesMock).toHaveBeenCalledWith("ws-1");
    expect(readForecastInputsMock).not.toHaveBeenCalled();
    expect(unavailable).toEqual([]);
    expect(candidates.map((candidate) => candidate.kind)).toEqual([
      "PROJECT_MARGIN_EROSION",
      "GROWING_REWORK",
      "AI_COST_ACCEPTANCE_DROP",
    ]);
  });

  it("stays quiet on over-bound or truncated reads without hiding the other rules", async () => {
    readForecastInputsMock.mockRejectedValue(new FakeForecastTooLarge());
    readReworkSignalCountsMock.mockResolvedValue(null);
    readAcceptanceByMonthMock.mockResolvedValue(null);

    const { candidates, unavailable } = await evaluateMarginRiskCandidates("ws-1", {
      asOf: AS_OF,
      timeZone: TZ,
      ruleFor,
    });

    expect(candidates.map((candidate) => candidate.kind)).toEqual(["PROJECT_MARGIN_EROSION"]);
    // Unreadable rules are left untouched rather than resolving their episodes.
    expect(unavailable).toEqual([
      "PROJECT_BUDGET_OVERRUN",
      "GROWING_REWORK",
      "AI_COST_ACCEPTANCE_DROP",
    ]);
  });

  it("stays quiet on an over-bound profitability read", async () => {
    readProfitabilityInputsMock.mockRejectedValue(new FakeProfitabilityTooLarge());

    const { candidates, unavailable } = await evaluateMarginRiskCandidates("ws-1", {
      asOf: AS_OF,
      timeZone: TZ,
      ruleFor,
    });

    expect(candidates.map((candidate) => candidate.kind)).toEqual([
      "PROJECT_BUDGET_OVERRUN",
      "GROWING_REWORK",
      "AI_COST_ACCEPTANCE_DROP",
    ]);
    expect(unavailable).toEqual(["PROJECT_MARGIN_EROSION"]);
  });

  it("skips inactive modules and keeps their kinds unavailable", async () => {
    readWorkspaceModulesMock.mockResolvedValue(["agents"]);

    const { candidates, unavailable } = await evaluateMarginRiskCandidates("ws-1", {
      asOf: AS_OF,
      timeZone: TZ,
      ruleFor,
    });

    expect(candidates.map((candidate) => candidate.kind)).toEqual([
      "GROWING_REWORK",
      "AI_COST_ACCEPTANCE_DROP",
    ]);
    expect(unavailable).toEqual(["PROJECT_BUDGET_OVERRUN", "PROJECT_MARGIN_EROSION"]);
    expect(hasForecastEstimatesMock).not.toHaveBeenCalled();
    expect(readForecastInputsMock).not.toHaveBeenCalled();
    expect(readProfitabilityInputsMock).not.toHaveBeenCalled();
  });

  it("marks all four kinds unavailable when both modules are inactive, reading no rule data", async () => {
    readWorkspaceModulesMock.mockResolvedValue([]);

    const { candidates, unavailable } = await evaluateMarginRiskCandidates("ws-1", {
      asOf: AS_OF,
      timeZone: TZ,
      ruleFor,
    });

    expect(candidates).toEqual([]);
    expect(unavailable).toEqual([
      "PROJECT_BUDGET_OVERRUN",
      "PROJECT_MARGIN_EROSION",
      "GROWING_REWORK",
      "AI_COST_ACCEPTANCE_DROP",
    ]);
    for (const mock of [
      hasForecastEstimatesMock,
      readForecastInputsMock,
      readProfitabilityInputsMock,
      readReworkSignalCountsMock,
      readAiCostByMonthMock,
      readAcceptanceByMonthMock,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("propagates unexpected read errors instead of swallowing them", async () => {
    readReworkSignalCountsMock.mockRejectedValue(new Error("connection reset"));
    await expect(
      evaluateMarginRiskCandidates("ws-1", { asOf: AS_OF, timeZone: TZ, ruleFor }),
    ).rejects.toThrow("connection reset");
  });
});
