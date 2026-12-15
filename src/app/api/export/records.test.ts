import { beforeEach, describe, expect, it, vi } from "vitest";
import { passwordTag } from "@/lib/auth/password";
import type { WorkspaceRole } from "@/modules/identity/workspace";

const authMock = vi.fn();
const findActiveSessionMock = vi.fn();
const touchSessionMock = vi.fn();
const findOwnerByIdMock = vi.fn();
const listMembershipsMock = vi.fn();
const recordAuditEventMock = vi.fn();

const modelNames = [
  "costEntry",
  "costAllocation",
  "project",
  "revenueDocument",
  "revenuePayment",
  "revenueRefund",
  "revenueWriteOff",
  "agent",
  "agentVersion",
  "agentRun",
  "budgetRecommendation",
] as const;

const emptyPrisma = Object.fromEntries(
  modelNames.map((name) => [name, { findMany: vi.fn(async (): Promise<unknown[]> => []) }]),
);

vi.mock("@/lib/db", () => ({ getPrisma: () => emptyPrisma }));
vi.mock("@/auth", () => ({ auth: () => authMock() }));
vi.mock("@/modules/identity/sessions", () => ({
  findActiveSession: (...args: unknown[]) => findActiveSessionMock(...args),
  touchSession: (...args: unknown[]) => touchSessionMock(...args),
}));
vi.mock("@/modules/identity/repository", () => ({
  findOwnerById: (...args: unknown[]) => findOwnerByIdMock(...args),
  listMemberships: (...args: unknown[]) => listMembershipsMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEvent: (...args: unknown[]) => recordAuditEventMock(...args),
}));

const costsRoute = await import("./costs/route");
const allocationsRoute = await import("./allocations/route");
const projectsRoute = await import("./projects/route");
const revenueRoute = await import("./revenue/route");
const agentsRoute = await import("./agents/route");
const recommendationsRoute = await import("./recommendations/route");
const archiveRoute = await import("./archive/route");

const owner = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  passwordHash: "$2b$12$records-export-test-hash",
};
const sessionRecord = {
  id: "session-1",
  lastSeenAt: new Date(),
  user: owner,
};
const validToken = {
  user: { id: owner.id, email: owner.email, name: owner.name },
  passwordTag: passwordTag(owner.passwordHash),
  sessionId: sessionRecord.id,
};

function membership(
  role: WorkspaceRole,
  modules: string[] = ["budget", "ai-costs", "micro-business", "agents"],
  permissionOverrides: { permission: string; effect: string }[] = [],
) {
  return { id: "ws-1", name: "Espace", kind: "PERSONAL", role, permissionOverrides, modules };
}

const EXPORT_ROUTES = [
  { name: "costs", url: "http://test.local/api/export/costs", get: costsRoute.GET, action: "export.costs" },
  { name: "allocations", url: "http://test.local/api/export/allocations", get: allocationsRoute.GET, action: "export.allocations" },
  { name: "projects", url: "http://test.local/api/export/projects", get: projectsRoute.GET, action: "export.projects" },
  { name: "revenue", url: "http://test.local/api/export/revenue", get: revenueRoute.GET, action: "export.revenue" },
  { name: "agents", url: "http://test.local/api/export/agents", get: agentsRoute.GET, action: "export.agents" },
  { name: "recommendations", url: "http://test.local/api/export/recommendations", get: recommendationsRoute.GET, action: "export.recommendations" },
];

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockReset().mockResolvedValue(validToken);
  findActiveSessionMock.mockReset().mockResolvedValue(sessionRecord);
  touchSessionMock.mockReset().mockResolvedValue(undefined);
  findOwnerByIdMock.mockReset().mockResolvedValue(owner);
  listMembershipsMock.mockReset().mockResolvedValue([membership("OWNER")]);
  recordAuditEventMock.mockReset().mockResolvedValue(undefined);
  for (const delegate of Object.values(emptyPrisma)) {
    delegate.findMany.mockReset().mockResolvedValue([]);
  }
});

describe("normalized CSV export routes (M18-05)", () => {
  it("answers 401 when signed out, before reading", async () => {
    authMock.mockResolvedValue(null);

    for (const route of EXPORT_ROUTES) {
      const response = await route.get(new Request(route.url));
      expect(response.status).toBe(401);
    }
  });

  it("answers 403 for a viewer without export permission", async () => {
    listMembershipsMock.mockResolvedValue([membership("VIEWER")]);

    for (const route of EXPORT_ROUTES) {
      const response = await route.get(new Request(route.url));
      expect(response.status).toBe(403);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("requires the domain read permission in addition to export", async () => {
    listMembershipsMock.mockResolvedValue([
      membership("ADMIN", undefined, [{ permission: "read-developer", effect: "DENY" }]),
    ]);

    for (const name of ["costs", "allocations", "agents"]) {
      const route = EXPORT_ROUTES.find((candidate) => candidate.name === name)!;
      const response = await route.get(new Request(route.url));
      expect(response.status).toBe(403);
    }
    for (const name of ["projects", "revenue", "recommendations"]) {
      const route = EXPORT_ROUTES.find((candidate) => candidate.name === name)!;
      const response = await route.get(new Request(route.url));
      expect(response.status).toBe(200);
    }
  });

  it("answers 404 when the entity's module is inactive", async () => {
    listMembershipsMock.mockResolvedValue([membership("MEMBER", ["development"])]);

    const projects = await projectsRoute.GET(new Request("http://test.local/api/export/projects"));
    const costs = await costsRoute.GET(new Request("http://test.local/api/export/costs"));
    expect(projects.status).toBe(404);
    expect(costs.status).toBe(404);
  });

  it("exports every new entity for an allowed member, formula-neutralised and audited", async () => {
    emptyPrisma.project.findMany.mockResolvedValue([
      {
        id: "p-1",
        clientId: null,
        name: "=CMD()",
        billingModel: "FIXED_PRICE",
        status: "ACTIVE",
        currency: "EUR",
        startDate: null,
        endDate: null,
        notes: null,
        archivedAt: null,
        createdAt: new Date("2026-11-01T00:00:00Z"),
        updatedAt: new Date("2026-11-01T00:00:00Z"),
      },
    ]);

    const response = await projectsRoute.GET(new Request("http://test.local/api/export/projects"));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toContain("projets.csv");
    const body = await response.text();
    expect(body).toContain("'=CMD()");
    expect(recordAuditEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "export.projects",
        entityType: "EXPORT",
        outcome: "SUCCESS",
        metadata: expect.objectContaining({ entity: "projects", rows: 1 }),
      }),
    );
  });

  it("audits each new CSV entity action", async () => {
    for (const route of EXPORT_ROUTES) {
      const response = await route.get(new Request(route.url));
      expect(response.status).toBe(200);
    }
    const actions = recordAuditEventMock.mock.calls.map((call) => (call[0] as { action: string }).action);
    expect(actions).toEqual(EXPORT_ROUTES.map((route) => route.action));
  });
});

describe("GET /api/export/archive (M18-05)", () => {
  it("answers 401 signed out and 403 without export", async () => {
    authMock.mockResolvedValue(null);
    expect((await archiveRoute.GET()).status).toBe(401);

    authMock.mockResolvedValue(validToken);
    listMembershipsMock.mockResolvedValue([membership("VIEWER")]);
    expect((await archiveRoute.GET()).status).toBe(403);
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("delivers a no-store normalized JSON archive, audited before the response", async () => {
    const response = await archiveRoute.GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Content-Disposition")).toContain("export-normalise-");
    const body = await response.json();
    expect(body).toMatchObject({
      formatVersion: 1,
      workspace: { id: "ws-1", name: "Espace", kind: "PERSONAL" },
      omitted: [],
      truncated: [],
    });
    expect(body.collections).toHaveProperty("costs");
    expect(body.collections).toHaveProperty("recommendations");
    expect(recordAuditEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "export.archive",
        entityType: "EXPORT",
        outcome: "SUCCESS",
        metadata: expect.objectContaining({ sections: 11, omitted: 0 }),
      }),
    );
  });

  it("withholds the archive when the audit entry cannot be written", async () => {
    recordAuditEventMock.mockRejectedValue(new Error("audit unavailable"));

    const response = await archiveRoute.GET();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "audit_unavailable" });
  });

  it("omits developer collections for a member denied read-developer", async () => {
    listMembershipsMock.mockResolvedValue([
      membership("MEMBER", undefined, [{ permission: "read-developer", effect: "DENY" }]),
    ]);

    const response = await archiveRoute.GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.collections).not.toHaveProperty("costs");
    expect(body.omitted).toEqual(
      expect.arrayContaining([{ collection: "costs", reason: "permission" }]),
    );
    expect(body.collections).toHaveProperty("recommendations");
  });
});
