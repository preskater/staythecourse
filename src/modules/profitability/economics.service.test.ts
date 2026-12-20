import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";

const findProjectMock = vi.fn();
const listProjectMappingsMock = vi.fn();
const listExplorerOptionsMock = vi.fn();
const getForecastAtCompletionMock = vi.fn();
const readProfitabilityInputsMock = vi.fn();
const listProjectRevenueDocumentsMock = vi.fn();
const readProjectImportedInvoicesMock = vi.fn();
const readProjectEstimatesMock = vi.fn();
const readProjectTimeEntriesMock = vi.fn();
const readRepositoryNamesMock = vi.fn();

class FakeEconomicsTooLarge extends Error {}
class FakeRevenueTooLarge extends Error {}
class FakeProfitabilityTooLarge extends Error {}
class FakeForecastTooLarge extends Error {}

vi.mock("@/modules/micro-business/repository", () => ({
  findProject: (...args: unknown[]) => findProjectMock(...args),
  ProjectRevenueTooLargeError: FakeRevenueTooLarge,
}));
vi.mock("@/modules/micro-business/mapping.repository", () => ({
  listProjectMappings: (...args: unknown[]) => listProjectMappingsMock(...args),
}));
vi.mock("@/modules/ai-costs/repository", () => ({
  listExplorerOptions: (...args: unknown[]) => listExplorerOptionsMock(...args),
}));
vi.mock("./forecast.service", () => ({
  getForecastAtCompletion: (...args: unknown[]) => getForecastAtCompletionMock(...args),
}));
vi.mock("./repository", () => ({
  readProfitabilityInputs: (...args: unknown[]) => readProfitabilityInputsMock(...args),
  ProfitabilityInputTooLargeError: FakeProfitabilityTooLarge,
}));
vi.mock("./forecast.repository", () => ({
  ForecastInputTooLargeError: FakeForecastTooLarge,
}));
vi.mock("./economics.repository", () => ({
  EconomicsInputTooLargeError: FakeEconomicsTooLarge,
  listProjectRevenueDocuments: (...args: unknown[]) => listProjectRevenueDocumentsMock(...args),
  readProjectImportedInvoices: (...args: unknown[]) => readProjectImportedInvoicesMock(...args),
  readProjectEstimates: (...args: unknown[]) => readProjectEstimatesMock(...args),
  readProjectTimeEntries: (...args: unknown[]) => readProjectTimeEntriesMock(...args),
  readRepositoryNames: (...args: unknown[]) => readRepositoryNamesMock(...args),
}));

const { getProjectEconomics } = await import("./economics.service");

const AS_OF = parseDateOnly("2026-06-30");
const project = {
  id: "P1",
  name: "Refonte",
  billingReference: null,
  clientId: null,
  clientName: "Client fictif",
  billingModel: "FIXED_PRICE",
  status: "ACTIVE",
  currency: "EUR",
  startDate: parseDateOnly("2026-01-01"),
  endDate: parseDateOnly("2026-09-30"),
  notes: null,
  archived: false,
} as const;

const sessionAs = (role: string, modules: string[] = ["micro-business", "development"]) =>
  ({
    workspace: { id: "ws-1", role, modules, name: "Entreprise", kind: "COMPANY" },
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  findProjectMock.mockResolvedValue(project);
  listProjectMappingsMock.mockResolvedValue([
    { id: "m1", projectId: "P1", projectName: "Refonte", repository: "acme/app", selector: "REPOSITORY", value: "" },
    { id: "m2", projectId: "P2", projectName: "Audit", repository: "acme/other", selector: "REPOSITORY", value: "" },
  ]);
  listExplorerOptionsMock.mockResolvedValue({
    provider: [],
    project: ["P1"],
    client: [],
    developer: [],
    repository: [],
    agent: [],
    environment: [],
  });
  getForecastAtCompletionMock.mockResolvedValue({
    ruleVersion: "v1",
    asOf: AS_OF,
    projects: [
      {
        projectId: "P1",
        projectName: "Refonte",
        currency: "EUR",
        asOf: AS_OF,
        endDate: parseDateOnly("2026-09-30"),
        actualToDate: new Decimal("100.00"),
        remaining: { state: "complete", amount: new Decimal("0.00") },
        recurring: {
          subscriptions: new Decimal("0.00"),
          businessExpenses: new Decimal("0.00"),
          total: new Decimal("0.00"),
        },
        computedTotal: new Decimal("150.00"),
        override: null,
        total: new Decimal("150.00"),
        overridden: false,
      },
      {
        projectId: "P2",
        projectName: "Audit",
        currency: "EUR",
        asOf: AS_OF,
        endDate: null,
        actualToDate: new Decimal("0.00"),
        remaining: { state: "insufficient", amount: null, reason: "no-end-date" },
        recurring: {
          subscriptions: new Decimal("0.00"),
          businessExpenses: new Decimal("0.00"),
          total: new Decimal("0.00"),
        },
        computedTotal: null,
        override: null,
        total: null,
        overridden: false,
      },
    ],
    currencies: [],
    truncated: false,
  });
  readProfitabilityInputsMock.mockResolvedValue({
    projects: [{ id: "P1", name: "Refonte" }],
    revenueDocuments: [],
    costEntries: [
      {
        id: "E1",
        amount: new Decimal("100.00"),
        currency: "EUR",
        periodStart: parseDateOnly("2026-05-10"),
        projectId: "P1",
        allocations: [],
        notes: null,
        sourceKind: "MANUAL",
        sourceProvider: null,
        actuality: "OBSERVED",
      },
    ],
  });
  listProjectRevenueDocumentsMock.mockResolvedValue([]);
  readProjectImportedInvoicesMock.mockResolvedValue({
    invoices: [
      {
        id: "bi-1",
        provider: "STRIPE",
        externalId: "in_1",
        kind: "INVOICE",
        number: "F-001",
        status: "PAID",
        currency: "USD",
        total: new Decimal("50.00"),
        amountPaid: new Decimal("50.00"),
        amountDue: new Decimal("0.00"),
        issuedOn: parseDateOnly("2026-06-01"),
      },
    ],
    truncated: false,
  });
  readProjectEstimatesMock.mockResolvedValue([
    {
      id: "est-1",
      projectId: "P1",
      currency: "EUR",
      amount: new Decimal("30.00"),
      rationale: "Solde",
      recordedOn: parseDateOnly("2026-06-01"),
      createdBy: "user-1",
      createdAt: parseDateOnly("2026-06-01"),
    },
  ]);
  readProjectTimeEntriesMock.mockResolvedValue({ totalMinutes: 60, count: 1, rows: [], truncated: false });
  readRepositoryNamesMock.mockResolvedValue(new Map([["acme/app", "Acme/App"]]));
});

describe("getProjectEconomics", () => {
  it("returns null for a foreign or unknown project without reading anything else", async () => {
    findProjectMock.mockResolvedValue(null);

    expect(await getProjectEconomics(sessionAs("OWNER"), "P-foreign", { asOf: AS_OF })).toBeNull();
    expect(findProjectMock).toHaveBeenCalledWith("ws-1", "P-foreign");
    expect(listProjectRevenueDocumentsMock).not.toHaveBeenCalled();
    expect(readProfitabilityInputsMock).not.toHaveBeenCalled();
  });

  it("hides the revenue sections honestly when the project's documents exceed their bound", async () => {
    listProjectRevenueDocumentsMock.mockRejectedValue(new FakeRevenueTooLarge());

    const view = await getProjectEconomics(sessionAs("MEMBER"), "P1", { asOf: AS_OF });

    expect(view).not.toBeNull();
    expect(view!.revenueError).toBe("too-large");
    expect(view!.revenue).toEqual([]);
    expect(view!.documents).toEqual([]);
    expect(view!.delivery.repositories).toHaveLength(1);
  });

  it("returns only revenue, imports and delivery for a role without read-internal-rates", async () => {
    const view = await getProjectEconomics(sessionAs("MEMBER"), "P1", { asOf: AS_OF });

    expect(view).not.toBeNull();
    expect(view!.confidential).toBeNull();
    expect(view!.confidentialError).toBeNull();
    expect(view!.currencies).toEqual(["USD"]);
    expect(view!.delivery.repositories).toEqual([{ repository: "acme/app", displayName: "Acme/App" }]);
    // No confidential read was issued at all.
    expect(readProfitabilityInputsMock).not.toHaveBeenCalled();
    expect(readProjectEstimatesMock).not.toHaveBeenCalled();
    expect(getForecastAtCompletionMock).not.toHaveBeenCalled();
    expect(listExplorerOptionsMock).not.toHaveBeenCalled();
  });

  it("computes costs, forecast and estimate variance for the owner, project-scoped", async () => {
    const view = await getProjectEconomics(sessionAs("OWNER"), "P1", { asOf: AS_OF });

    expect(view!.confidential).not.toBeNull();
    expect(view!.confidential!.ruleVersion).toBe("v1");
    expect(view!.confidential!.forecast.map((row) => row.projectId)).toEqual(["P1"]);
    expect(view!.confidential!.costs[0].directCost.toFixed(2)).toBe("100.00");
    expect(view!.confidential!.costs[0].directEntries[0].entryId).toBe("E1");
    // Estimate 30 + direct cost 100 on 06-01 = 130 implied; retained 150 -> +20.
    expect(view!.confidential!.estimateVariance[0].rows[0].impliedTotal.toFixed(2)).toBe("130.00");
    expect(view!.confidential!.estimateVariance[0].rows[0].variance?.toFixed(2)).toBe("20.00");
    expect(view!.confidential!.explorerAvailable).toBe(true);
    expect(view!.confidential!.explorerFrom?.toISOString().slice(0, 10)).toBe("2026-05-10");
    expect(view!.currencies).toEqual(["EUR", "USD"]);
  });

  it("skips time entries and integration repository names when the development module is off", async () => {
    const view = await getProjectEconomics(sessionAs("OWNER", ["micro-business"]), "P1", { asOf: AS_OF });

    expect(view!.delivery.developmentEnabled).toBe(false);
    expect(view!.delivery.time).toBeNull();
    expect(view!.delivery.repositories).toEqual([{ repository: "acme/app", displayName: null }]);
    expect(readProjectTimeEntriesMock).not.toHaveBeenCalled();
    expect(readRepositoryNamesMock).not.toHaveBeenCalled();
  });

  it("hides confidential sections honestly when a read exceeds its bound", async () => {
    readProjectEstimatesMock.mockRejectedValue(new FakeEconomicsTooLarge());

    const view = await getProjectEconomics(sessionAs("OWNER"), "P1", { asOf: AS_OF });

    expect(view).not.toBeNull();
    expect(view!.confidential).toBeNull();
    expect(view!.confidentialError).toBe("too-large");
    expect(view!.delivery.repositories).toHaveLength(1);
  });
});
