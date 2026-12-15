import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth/guard";

const costEntryFindMany = vi.fn();
const costAllocationFindMany = vi.fn();
const projectFindMany = vi.fn();
const revenueDocumentFindMany = vi.fn();
const agentFindMany = vi.fn();
const budgetRecommendationFindMany = vi.fn();

vi.mock("@/lib/db", () => ({
  getPrisma: () => ({
    costEntry: { findMany: costEntryFindMany },
    costAllocation: { findMany: costAllocationFindMany },
    project: { findMany: projectFindMany },
    revenueDocument: { findMany: revenueDocumentFindMany },
    agent: { findMany: agentFindMany },
    budgetRecommendation: { findMany: budgetRecommendationFindMany },
  }),
}));

const {
  exportAgents,
  exportAllocations,
  exportCosts,
  exportProjects,
  exportRecommendations,
  exportRevenue,
  EXPORT_ENTITIES,
} = await import("./exports");

const USER: SessionUser = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: {
    id: "ws-1",
    name: "Personnel",
    kind: "PERSONAL",
    role: "OWNER",
    permissionOverrides: [],
    modules: ["budget", "ai-costs", "micro-business", "agents"],
  },
};

const DATE = new Date("2026-11-05T10:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("normalized CSV exports (M18-05)", () => {
  it("registers the six new entities", () => {
    for (const entity of ["costs", "allocations", "projects", "revenue", "agents", "recommendations"]) {
      expect(EXPORT_ENTITIES).toContain(entity);
    }
  });

  it("exports costs with exact decimals, ISO dates and neutralised formulas", async () => {
    costEntryFindMany.mockResolvedValue([
      {
        id: "cost-1",
        periodStart: new Date("2026-11-01T00:00:00.000Z"),
        periodEnd: new Date("2026-11-30T00:00:00.000Z"),
        amount: new Decimal("-12.50"),
        currency: "EUR",
        actuality: "OBSERVED",
        status: "FINALIZED",
        sourceKind: "MANUAL",
        sourceProvider: null,
        sourceExternalId: null,
        sourceImportId: null,
        sourceRowNumber: null,
        sourceEnteredBy: "user-1",
        sourceCapturedAt: DATE,
        notes: "=SUM(A1)",
        projectId: "project-1",
        clientId: null,
        repository: null,
        developerId: null,
        agentId: null,
        issueId: null,
        pullRequestId: null,
        environment: null,
        tags: ["prod", "api"],
        finalizedAt: DATE,
        createdAt: DATE,
        updatedAt: DATE,
      },
    ]);

    const file = await exportCosts(USER);

    expect(file).toMatchObject({ entity: "costs", fileName: "couts.csv", rowCount: 1, truncated: false, scope: "all" });
    const lines = file.csv.split("\r\n");
    expect(lines[0]).toContain("periode_debut");
    expect(lines[0]).toContain("etiquettes");
    expect(lines[1]).toContain("-12.50");
    expect(lines[1]).toContain("2026-11-01");
    expect(lines[1]).toContain("2026-11-05T10:00:00.000Z");
    expect(lines[1]).toContain("prod|api");
    expect(lines[1]).toContain("'=SUM(A1)");
  });

  it("exports allocations with the entry currency and measure", async () => {
    costAllocationFindMany.mockResolvedValue([
      {
        id: "alloc-1",
        entryId: "cost-1",
        amount: new Decimal("10.00"),
        projectId: "project-1",
        clientId: null,
        repository: "acme/api",
        developerId: null,
        agentId: null,
        issueId: null,
        pullRequestId: null,
        environment: null,
        tags: ["prod"],
        policyVersionId: "policy-v1",
        policyMeasure: new Decimal("0.5000000000"),
        createdAt: DATE,
        updatedAt: DATE,
        entry: { currency: "EUR" },
      },
    ]);

    const file = await exportAllocations(USER);

    expect(file.fileName).toBe("allocations.csv");
    const line = file.csv.split("\r\n")[1];
    expect(line).toContain("alloc-1");
    expect(line).toContain("10.00");
    expect(line).toContain("EUR");
    expect(line).toContain("0.5");
  });

  it("exports projects, revenue, agents and recommendations with their timestamps", async () => {
    projectFindMany.mockResolvedValue([
      {
        id: "project-1",
        clientId: null,
        name: "Refonte",
        billingModel: "FIXED_PRICE",
        status: "ACTIVE",
        currency: "EUR",
        startDate: new Date("2026-01-01T00:00:00.000Z"),
        endDate: null,
        notes: null,
        archivedAt: null,
        createdAt: DATE,
        updatedAt: DATE,
      },
    ]);
    revenueDocumentFindMany.mockResolvedValue([
      {
        id: "invoice-1",
        projectId: "project-1",
        clientId: "client-1",
        creditNoteForId: null,
        kind: "INVOICE",
        currency: "EUR",
        amount: new Decimal("1200.00"),
        issuedOn: new Date("2026-11-10T00:00:00.000Z"),
        dueOn: new Date("2026-12-10T00:00:00.000Z"),
        recognizedOn: null,
        recognizedAmount: null,
        notes: "=1+1",
        createdAt: DATE,
        updatedAt: DATE,
      },
    ]);
    agentFindMany.mockResolvedValue([
      { id: "agent-1", name: "Reviewer", status: "ACTIVE", createdAt: DATE, updatedAt: DATE },
    ]);
    budgetRecommendationFindMany.mockResolvedValue([
      {
        id: "rec-1",
        userId: null,
        categoryId: "cat-1",
        currency: "EUR",
        targetYear: 2026,
        targetMonth: 11,
        formulaVersion: 1,
        proposedAmount: new Decimal("400.00"),
        previousAmount: new Decimal("300.00"),
        status: "DISMISSED",
        evidence: { months: 3 },
        budgetId: null,
        createdAt: DATE,
        decidedAt: DATE,
      },
    ]);

    const projects = await exportProjects(USER);
    const revenue = await exportRevenue(USER);
    const agents = await exportAgents(USER);
    const recommendations = await exportRecommendations(USER);

    expect(projects.fileName).toBe("projets.csv");
    expect(projects.csv).toContain("2026-01-01");
    expect(revenue.fileName).toBe("revenus.csv");
    expect(revenue.csv).toContain("1200.00");
    expect(revenue.csv).toContain("'=1+1");
    expect(agents.fileName).toBe("agents.csv");
    expect(agents.csv).toContain("Reviewer");
    expect(recommendations.fileName).toBe("recommandations.csv");
    expect(recommendations.csv).toContain("400.00");
    expect(recommendations.csv).toContain("300.00");
    expect(recommendations.csv).toContain('""months"":3');
  });

  it("bounds a large export and reports truncation", async () => {
    projectFindMany.mockResolvedValue(
      Array.from({ length: 10_001 }, (_, index) => ({
        id: `p-${index}`,
        clientId: null,
        name: `Project ${index}`,
        billingModel: "FIXED_PRICE",
        status: "ACTIVE",
        currency: "EUR",
        startDate: null,
        endDate: null,
        notes: null,
        archivedAt: null,
        createdAt: DATE,
        updatedAt: DATE,
      })),
    );

    const file = await exportProjects(USER);

    expect(file.rowCount).toBe(10_000);
    expect(file.truncated).toBe(true);
  });
});
