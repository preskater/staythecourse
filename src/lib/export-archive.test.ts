import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth/guard";
import { ARCHIVE_COLLECTION_LIMIT } from "./export-archive";

const delegates: Record<string, { findMany: ReturnType<typeof vi.fn> }> = {
  costEntry: { findMany: vi.fn() },
  costAllocation: { findMany: vi.fn() },
  project: { findMany: vi.fn() },
  revenueDocument: { findMany: vi.fn() },
  revenuePayment: { findMany: vi.fn() },
  revenueRefund: { findMany: vi.fn() },
  revenueWriteOff: { findMany: vi.fn() },
  agent: { findMany: vi.fn() },
  agentVersion: { findMany: vi.fn() },
  agentRun: { findMany: vi.fn() },
  budgetRecommendation: { findMany: vi.fn() },
};

const prisma = Object.fromEntries(
  Object.entries(delegates).map(([name, delegate]) => [name, { findMany: delegate.findMany }]),
);

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { buildWorkspaceArchive } = await import("./export-archive");

const NOW = new Date("2026-12-15T12:00:00.000Z");

function user(overrides: { permissionOverrides?: { permission: string; effect: string }[]; modules?: string[]; role?: "OWNER" | "ADMIN" } = {}): SessionUser {
  return {
    id: "user-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-1",
      name: "Espace fictif",
      kind: "PERSONAL",
      role: overrides.role ?? "OWNER",
      permissionOverrides: overrides.permissionOverrides ?? [],
      modules: (overrides.modules ?? ["budget", "ai-costs", "micro-business", "agents"]) as never,
    },
  };
}

function emptyAll() {
  for (const delegate of Object.values(delegates)) {
    delegate.findMany.mockReset().mockResolvedValue([]);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  emptyAll();
});

describe("buildWorkspaceArchive", () => {
  it("returns normalized collections with stable ids, decimal strings and ISO instants", async () => {
    delegates.costEntry.findMany.mockResolvedValue([
      {
        id: "cost-1",
        periodStart: new Date("2026-11-01T00:00:00.000Z"),
        periodEnd: new Date("2026-11-30T00:00:00.000Z"),
        amount: new Decimal("12.50"),
        currency: "EUR",
        actuality: "OBSERVED",
        status: "FINALIZED",
        sourceKind: "MANUAL",
        sourceProvider: null,
        sourceExternalId: null,
        sourceImportId: null,
        sourceRowNumber: null,
        sourceEnteredBy: "user-1",
        sourceCapturedAt: NOW,
        notes: null,
        projectId: "project-1",
        clientId: null,
        repository: null,
        developerId: null,
        agentId: null,
        issueId: null,
        pullRequestId: null,
        environment: null,
        tags: [],
        finalizedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);
    delegates.agentRun.findMany.mockResolvedValue([
      {
        id: "run-1",
        agentVersionId: "version-1",
        externalRef: "run-ref",
        traceId: null,
        startedAt: NOW,
        endedAt: null,
        inputTokens: 10,
        outputTokens: 5,
        retries: 0,
        toolCalls: 1,
        result: "SUCCEEDED",
        initiator: "ci",
        deliveryLinks: [],
        taskType: "UNKNOWN",
        outcome: "UNKNOWN",
        classificationSource: null,
        createdAt: NOW,
        updatedAt: NOW,
        // Even if a mock row carried it, the archive never copies captured content.
        prompt: "secret prompt",
        completion: "secret completion",
      },
    ]);

    const result = await buildWorkspaceArchive(user(), NOW);
    const { archive } = result;

    expect(archive.formatVersion).toBe(1);
    expect(archive.generatedAt).toBe(NOW.toISOString());
    expect(archive.workspace).toEqual({ id: "ws-1", name: "Espace fictif", kind: "PERSONAL" });
    expect(Object.keys(archive.collections)).toEqual(
      expect.arrayContaining([
        "costs", "allocations", "projects", "revenueDocuments", "revenuePayments",
        "revenueRefunds", "revenueWriteOffs", "agents", "agentVersions", "agentRuns",
        "recommendations",
      ]),
    );
    expect(archive.collections.costs[0]).toMatchObject({
      id: "cost-1",
      amount: "12.50",
      periodStart: "2026-11-01",
      periodEnd: "2026-11-30",
      createdAt: NOW.toISOString(),
    });
    expect(archive.omitted).toEqual([]);
    expect(archive.truncated).toEqual([]);
    expect(JSON.stringify(archive)).not.toContain("secret prompt");
    expect(JSON.stringify(archive)).not.toContain("secret completion");
    expect(result.fileName).toBe("export-normalise-2026-12-15.json");
    expect(delegates.costEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: ARCHIVE_COLLECTION_LIMIT + 1 }),
    );
  });

  it("omits collections when the member lacks the domain read permission", async () => {
    const result = await buildWorkspaceArchive(
      user({
        role: "ADMIN",
        permissionOverrides: [{ permission: "read-developer", effect: "DENY" }],
      }),
      NOW,
    );

    expect(result.archive.omitted).toEqual([
      { collection: "costs", reason: "permission" },
      { collection: "allocations", reason: "permission" },
      { collection: "agents", reason: "permission" },
      { collection: "agentVersions", reason: "permission" },
      { collection: "agentRuns", reason: "permission" },
    ]);
    expect(result.archive.collections).not.toHaveProperty("costs");
    expect(result.archive.collections).toHaveProperty("projects");
    expect(result.archive.collections).toHaveProperty("recommendations");
    expect(delegates.costEntry.findMany).not.toHaveBeenCalled();
    expect(delegates.agent.findMany).not.toHaveBeenCalled();
    expect(delegates.project.findMany).toHaveBeenCalled();
  });

  it("omits collections when the module is inactive, with an explicit reason", async () => {
    const result = await buildWorkspaceArchive(
      user({ modules: ["budget"] }),
      NOW,
    );

    expect(result.archive.omitted).toEqual([
      { collection: "costs", reason: "module_inactive" },
      { collection: "allocations", reason: "module_inactive" },
      { collection: "projects", reason: "module_inactive" },
      { collection: "revenueDocuments", reason: "module_inactive" },
      { collection: "revenuePayments", reason: "module_inactive" },
      { collection: "revenueRefunds", reason: "module_inactive" },
      { collection: "revenueWriteOffs", reason: "module_inactive" },
      { collection: "agents", reason: "module_inactive" },
      { collection: "agentVersions", reason: "module_inactive" },
      { collection: "agentRuns", reason: "module_inactive" },
    ]);
    expect(Object.keys(result.archive.collections)).toEqual(["recommendations"]);
  });

  it("records every collection cut by the per-collection bound", async () => {
    delegates.project.findMany.mockResolvedValue(
      Array.from({ length: ARCHIVE_COLLECTION_LIMIT + 1 }, (_, index) => ({
        id: `project-${index}`,
        clientId: null,
        name: "Projet",
        billingModel: "FIXED_PRICE",
        status: "ACTIVE",
        currency: "EUR",
        startDate: null,
        endDate: null,
        notes: null,
        archivedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      })),
    );

    const result = await buildWorkspaceArchive(user(), NOW);

    expect(result.archive.truncated).toEqual(["projects"]);
    expect(result.archive.collections.projects).toHaveLength(ARCHIVE_COLLECTION_LIMIT);
  });
});
