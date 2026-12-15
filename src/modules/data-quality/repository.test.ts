import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth/guard";

const transactionFindMany = vi.fn();
const bankFindMany = vi.fn();
const aiConnectionFindMany = vi.fn();
const auditFindMany = vi.fn();
const getPrismaMock = vi.fn();

vi.mock("@/lib/db", () => ({
  getPrisma: () => getPrismaMock(),
}));
vi.mock("@/modules/ai-costs/invoice.repository", () => ({
  readReconciliationMonth: vi.fn(async () => ({ estimated: [], reported: [], invoices: [] })),
}));
vi.mock("@/modules/ai-costs/repository", () => ({
  listInboxEntries: vi.fn(async () => ({ entries: [], truncated: false })),
}));

const { readDataQualityReport } = await import("./repository");

const NOW = new Date("2026-12-15T12:00:00.000Z");

function session(
  overrides: {
    permissionOverrides?: { permission: string; effect: string }[];
    modules?: string[];
    kind?: "PERSONAL" | "COMPANY";
  } = {},
): SessionUser {
  return {
    id: "user-1",
    email: "member@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-1",
      name: "Personnel",
      kind: overrides.kind ?? "PERSONAL",
      role: "MEMBER",
      permissionOverrides: overrides.permissionOverrides ?? [],
      modules: (overrides.modules ?? ["budget"]) as never,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getPrismaMock.mockReset().mockReturnValue({
    transaction: { findMany: transactionFindMany },
    bankConnection: { findMany: bankFindMany },
    aiProviderConnection: { findMany: aiConnectionFindMany },
    auditEvent: { findMany: auditFindMany },
  });
  transactionFindMany.mockReset().mockResolvedValue([]);
  bankFindMany.mockReset().mockResolvedValue([]);
  aiConnectionFindMany.mockReset().mockResolvedValue([]);
  auditFindMany.mockReset().mockResolvedValue([]);
});

describe("readDataQualityReport", () => {
  it("never calls the database for a member denied every domain permission", async () => {
    const report = await readDataQualityReport(
      session({
        permissionOverrides: [
          { permission: "read-developer", effect: "DENY" },
          { permission: "read-financial", effect: "DENY" },
        ],
        modules: ["budget", "development", "ai-costs"],
      }),
      NOW,
    );

    expect(report.totalFindings).toBe(0);
    expect(report.sections.every((section) => section.state === "forbidden")).toBe(true);
    expect(getPrismaMock).not.toHaveBeenCalled();
    expect(transactionFindMany).not.toHaveBeenCalled();
    expect(bankFindMany).not.toHaveBeenCalled();
  });

  it("scopes duplicate detection to the viewer's visible transactions and keeps labels out of findings", async () => {
    transactionFindMany.mockResolvedValue([
        {
          id: "tx-1",
          accountId: "acc-1",
          operationDate: new Date("2026-11-05T00:00:00.000Z"),
          label: "Courses privées",
          amount: { toFixed: () => "12.50" },
          currency: "EUR",
          account: { name: "Compte courant" },
        },
        {
          id: "tx-2",
          accountId: "acc-1",
          operationDate: new Date("2026-11-05T00:00:00.000Z"),
          label: "Courses privées",
          amount: { toFixed: () => "12.50" },
          currency: "EUR",
          account: { name: "Compte courant" },
        },
      ]);

    const report = await readDataQualityReport(
      session({
        permissionOverrides: [{ permission: "read-developer", effect: "DENY" }],
        modules: ["budget"],
      }),
      NOW,
    );

    const duplicate = report.sections.find((section) => section.category === "duplicate_candidates")!;
    expect(duplicate.state).toBe("ok");
    expect(duplicate.findings).toHaveLength(1);
    expect(JSON.stringify(duplicate.findings)).not.toContain("Courses privées");
    expect(duplicate.findings[0]).toMatchObject({
      title: "Doublons candidats",
      href: "/budget?tab=operations&month=2026-11&account=acc-1",
      detail: expect.stringContaining("Compte courant"),
    });

    const query = transactionFindMany.mock.calls[0][0];
    expect(query.where.workspaceId).toBe("ws-1");
    expect(query.where.operationDate.gte).toEqual(new Date("2026-01-01T00:00:00.000Z"));
    expect(query.where.AND).toEqual([
      {
        OR: [
          { scope: { in: ["SHARED", "READ_ONLY"] } },
          { userId: "user-1" },
        ],
      },
      {
        account: {
          OR: [
            { scope: { in: ["SHARED", "READ_ONLY"] } },
            { userId: "user-1" },
          ],
        },
      },
    ]);
    expect(query.take).toBe(5_001);
  });

  it("isolates a read failure to its section instead of reporting zero findings", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    transactionFindMany.mockRejectedValue(new Error("database offline"));

    const report = await readDataQualityReport(
      session({
        permissionOverrides: [{ permission: "read-developer", effect: "DENY" }],
        modules: ["budget"],
        kind: "COMPANY",
      }),
      NOW,
    );

    const duplicate = report.sections.find((section) => section.category === "duplicate_candidates")!;
    expect(duplicate.state).toBe("error");
    expect(duplicate.note).toContain("ce n'est pas une absence de problème");
    expect(
      report.sections.find((section) => section.category === "stale_sources")?.state,
    ).toBe("ok");
    consoleError.mockRestore();
  });

  it("does not read bank connections in a personal workspace without personal-scope access", async () => {
    const report = await readDataQualityReport(session({ modules: ["budget"] }), NOW);

    expect(bankFindMany).not.toHaveBeenCalled();
    expect(report.sections.find((section) => section.category === "stale_sources")).toMatchObject({
      state: "forbidden",
      findings: [],
    });
    expect(
      report.sections.find((section) => section.category === "incomplete_periods"),
    ).toMatchObject({ state: "forbidden", findings: [] });
  });

  it("reads bank connections when an owner override grants personal-scope access", async () => {
    const report = await readDataQualityReport(
      session({
        modules: ["budget"],
        permissionOverrides: [
          { permission: "access-personal-scope", effect: "ALLOW" },
          { permission: "read-developer", effect: "DENY" },
        ],
      }),
      NOW,
    );

    expect(bankFindMany).toHaveBeenCalled();
    expect(report.sections.find((section) => section.category === "stale_sources")?.state).toBe("ok");
  });

  it("reports failed AI provider imports from their audit outcome", async () => {
    auditFindMany.mockResolvedValue([
      {
        id: "audit-1",
        entityId: "ai-1",
        outcome: "FAILED",
        metadata: { provider: "OPENAI", kind: "ai_costs", error: "UNAUTHORIZED" },
      },
    ]);

    const report = await readDataQualityReport(
      session({ modules: ["ai-costs"], kind: "COMPANY" }),
      NOW,
    );

    const query = auditFindMany.mock.calls[0][0];
    expect(query.select).toMatchObject({ outcome: true });
    const incomplete = report.sections.find((section) => section.category === "incomplete_periods")!;
    expect(incomplete.state).toBe("ok");
    expect(incomplete.findings).toEqual([
      expect.objectContaining({
        id: "incomplete:ai:audit-1",
        severity: "error",
        detail: expect.stringContaining("UNAUTHORIZED"),
      }),
    ]);
  });
});
