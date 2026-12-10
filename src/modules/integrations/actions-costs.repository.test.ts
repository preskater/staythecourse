import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const connection = { id: "connection-1", workspaceId: "ws-1", provider: "GITHUB" };
const member = { id: "m-1", workspaceId: "ws-1", userId: "user-1" };
const rates: Row[] = [];
const entries: Row[] = [];
const recordAuditMock = vi.fn();

vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditMock(...args),
}));

const prisma = {
  integrationConnection: {
    findFirst: vi.fn(async ({ where }: { where: Row }) =>
      connection.id === where.id && connection.workspaceId === where.workspaceId ? connection : null,
    ),
  },
  workspaceMember: {
    findFirst: vi.fn(async ({ where }: { where: Row }) =>
      member.workspaceId === where.workspaceId && member.userId === where.userId ? member : null,
    ),
  },
  ciMinuteRate: {
    upsert: vi.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const key = where.connectionId_os_effectiveFrom as Row;
      const found = rates.find(
        (row) =>
          row.connectionId === key.connectionId &&
          row.os === key.os &&
          (row.effectiveFrom as Date).getTime() === (key.effectiveFrom as Date).getTime(),
      );
      if (found) {
        Object.assign(found, update);
        return found;
      }
      const row = { id: `rate-${rates.length + 1}`, ...create };
      rates.push(row);
      return row;
    }),
    findMany: vi.fn(async ({ where }: { where: Row }) =>
      rates.filter(
        (row) => row.workspaceId === where.workspaceId && row.connectionId === where.connectionId,
      ),
    ),
  },
  costEntry: {
    findFirst: vi.fn(
      async ({ where }: { where: Row }) =>
        entries.find(
          (row) => row.workspaceId === where.workspaceId && row.importKey === where.importKey,
        ) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Row }) => {
      const row = { id: `entry-${entries.length + 1}`, ...data };
      entries.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Row }) => {
      const row = entries.find((candidate) => candidate.id === where.id)!;
      Object.assign(row, data);
      return row;
    }),
  },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { listCiMinuteRates, saveCiMinuteRate, saveDerivedActionsCosts } = await import(
  "./actions-costs.repository"
);

beforeEach(() => {
  rates.length = 0;
  entries.length = 0;
  vi.clearAllMocks();
});

describe("saveCiMinuteRate", () => {
  it("upserts one OS rate and audits it without the amount", async () => {
    const saved = await saveCiMinuteRate("ws-1", "user-1", "connection-1", {
      os: "UBUNTU",
      amountPerMinute: "0.008",
      currency: "USD",
      effectiveFrom: new Date("2026-12-01T15:00:00Z"),
    });

    expect(saved).toMatchObject({ os: "UBUNTU", currency: "USD" });
    expect(new Decimal(saved.amountPerMinute.toString()).toFixed(6)).toBe("0.008000");
    expect(saved.effectiveFrom).toEqual(new Date("2026-12-01T00:00:00Z"));
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ci_rate.write",
        entityType: "CI_RATE",
        metadata: { os: "UBUNTU", currency: "USD" },
      }),
    );
  });

  it("refuses an unknown OS, a non-positive amount and a foreign connection", async () => {
    await expect(
      saveCiMinuteRate("ws-1", "user-1", "connection-1", {
        os: "AIX",
        amountPerMinute: "1",
        currency: "USD",
        effectiveFrom: new Date(),
      }),
    ).rejects.toThrow(/expected one of/);
    await expect(
      saveCiMinuteRate("ws-1", "user-1", "connection-1", {
        os: "UBUNTU",
        amountPerMinute: "0",
        currency: "USD",
        effectiveFrom: new Date(),
      }),
    ).rejects.toThrow(/positive/);
    await expect(
      saveCiMinuteRate("ws-2", "user-1", "connection-1", {
        os: "UBUNTU",
        amountPerMinute: "1",
        currency: "USD",
        effectiveFrom: new Date(),
      }),
    ).rejects.toThrow(/connectionId/);
  });
});

describe("listCiMinuteRates", () => {
  it("returns Decimal amounts scoped to the connection", async () => {
    rates.push(
      {
        id: "rate-1",
        workspaceId: "ws-1",
        connectionId: "connection-1",
        os: "UBUNTU",
        amountPerMinute: "0.008000",
        currency: "USD",
        effectiveFrom: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "rate-2",
        workspaceId: "ws-2",
        connectionId: "connection-1",
        os: "WINDOWS",
        amountPerMinute: "0.016000",
        currency: "USD",
        effectiveFrom: new Date("2026-01-01T00:00:00Z"),
      },
    );

    const list = await listCiMinuteRates("ws-1", "connection-1");
    expect(list).toHaveLength(1);
    expect(list[0].amountPerMinute).toBeInstanceOf(Decimal);
    expect(new Decimal(list[0].amountPerMinute.toString()).toFixed(3)).toBe("0.008");
  });
});

describe("saveDerivedActionsCosts", () => {
  const derived = (importKey: string) => ({
    repository: "acme/api",
    projectId: "project-1",
    currency: "USD",
    amount: new Decimal("0.88"),
    importKey,
    periodStart: new Date("2026-12-01T00:00:00Z"),
    periodEnd: new Date("2027-01-01T00:00:00Z"),
    billableMinutes: 16,
  });

  it("creates a draft, refreshes a draft and never overwrites a finalized entry", async () => {
    entries.push(
      { id: "draft", workspaceId: "ws-1", importKey: "draft", status: "DRAFT" },
      { id: "final", workspaceId: "ws-1", importKey: "final", status: "FINALIZED" },
    );

    const result = await saveDerivedActionsCosts(
      "ws-1",
      [derived("draft"), derived("final"), derived("new")],
      new Date("2026-12-10T12:00:00Z"),
    );

    expect(result).toEqual({ created: 1, updated: 1, skipped: 1 });
    expect(entries.find((row) => row.id === "draft")?.amount).toBe("0.88");
    expect(entries.find((row) => row.id === "final")?.amount).toBeUndefined();
    expect(entries.find((row) => row.importKey === "new")).toMatchObject({
      workspaceId: "ws-1",
      importKey: "new",
      amount: "0.88",
      currency: "USD",
      actuality: "DERIVED",
      status: "DRAFT",
    });
  });
});
