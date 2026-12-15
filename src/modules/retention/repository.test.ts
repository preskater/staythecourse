import { beforeEach, describe, expect, it, vi } from "vitest";

const policyFindMany = vi.fn();
const policyUpsert = vi.fn();
const policyDeleteMany = vi.fn();
const memberFindUnique = vi.fn();
const transaction = vi.fn();

const agentRunCount = vi.fn();
const agentRunDeleteMany = vi.fn();
const costEntryCount = vi.fn();
const costEntryDeleteMany = vi.fn();
const aiCostLineCount = vi.fn();
const aiCostLineDeleteMany = vi.fn();
const aiUsageLineCount = vi.fn();
const aiUsageLineDeleteMany = vi.fn();
const budgetTransactionCount = vi.fn();
const budgetTransactionFindMany = vi.fn();
const budgetTransactionDeleteMany = vi.fn();
const bankIgnoredCreateMany = vi.fn();
const budgetCount = vi.fn();
const budgetDeleteMany = vi.fn();
const seatCount = vi.fn();
const seatDeleteMany = vi.fn();
const usageCount = vi.fn();
const usageDeleteMany = vi.fn();

const prisma = {
  retentionPolicy: {
    findMany: policyFindMany,
    upsert: policyUpsert,
    deleteMany: policyDeleteMany,
  },
  workspaceMember: { findUnique: memberFindUnique },
  agentRun: { count: agentRunCount, deleteMany: agentRunDeleteMany },
  costEntry: { count: costEntryCount, deleteMany: costEntryDeleteMany },
  aiCostLine: { count: aiCostLineCount, deleteMany: aiCostLineDeleteMany },
  aiUsageLine: { count: aiUsageLineCount, deleteMany: aiUsageLineDeleteMany },
  transaction: {
    count: budgetTransactionCount,
    findMany: budgetTransactionFindMany,
    deleteMany: budgetTransactionDeleteMany,
  },
  bankIgnoredTransaction: { createMany: bankIgnoredCreateMany },
  budget: { count: budgetCount, deleteMany: budgetDeleteMany },
  copilotSeatSnapshot: { count: seatCount, deleteMany: seatDeleteMany },
  copilotUsageDay: { count: usageCount, deleteMany: usageDeleteMany },
  $transaction: transaction,
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  listRetentionOverrides,
  pruneAgentRuns,
  pruneAggregates,
  pruneCosts,
  pruneFinancialRecords,
  setRetentionPolicy,
} = await import("./repository");

const CUTOFF = new Date("2025-12-15T12:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  transaction.mockImplementation(async (work: unknown) =>
    typeof work === "function" ? work(prisma) : Promise.all(work as Promise<unknown>[]),
  );
  policyUpsert.mockResolvedValue({});
  policyDeleteMany.mockResolvedValue({ count: 1 });
});

describe("listRetentionOverrides", () => {
  it("reads only the session workspace's overrides", async () => {
    policyFindMany.mockResolvedValue([{ dataClass: "prompts", retentionDays: 7 }]);

    expect(await listRetentionOverrides("ws-1")).toEqual([
      { dataClass: "prompts", retentionDays: 7 },
    ]);
    expect(policyFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1" } }),
    );
  });
});

describe("setRetentionPolicy", () => {
  it("lets the owner set a custom window", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });

    expect(
      await setRetentionPolicy({
        workspaceId: "ws-1",
        actorId: "owner-1",
        dataClass: "prompts",
        retentionDays: 7,
      }),
    ).toBe("ok");

    expect(policyUpsert).toHaveBeenCalledWith({
      where: { workspaceId_dataClass: { workspaceId: "ws-1", dataClass: "prompts" } },
      create: { workspaceId: "ws-1", dataClass: "prompts", retentionDays: 7 },
      update: { retentionDays: 7 },
    });
  });

  it("stores an explicit never and resets to default by deleting the row", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });

    expect(
      await setRetentionPolicy({
        workspaceId: "ws-1",
        actorId: "owner-1",
        dataClass: "prompts",
        retentionDays: null,
      }),
    ).toBe("ok");
    expect(policyUpsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        create: { workspaceId: "ws-1", dataClass: "prompts", retentionDays: null },
      }),
    );

    expect(
      await setRetentionPolicy({
        workspaceId: "ws-1",
        actorId: "owner-1",
        dataClass: "prompts",
        retentionDays: undefined,
      }),
    ).toBe("ok");
    expect(policyDeleteMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", dataClass: "prompts" },
    });
  });

  it("refuses non-owners without writing", async () => {
    memberFindUnique.mockResolvedValue({ role: "ADMIN" });

    expect(
      await setRetentionPolicy({
        workspaceId: "ws-1",
        actorId: "admin-1",
        dataClass: "prompts",
        retentionDays: 7,
      }),
    ).toBe("forbidden");
    expect(policyUpsert).not.toHaveBeenCalled();
    expect(policyDeleteMany).not.toHaveBeenCalled();
  });

  it("refuses unknown classes and invalid windows, including audit below 365 days", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });

    expect(
      await setRetentionPolicy({
        workspaceId: "ws-1",
        actorId: "owner-1",
        dataClass: "unknown" as never,
        retentionDays: 7,
      }),
    ).toBe("invalid");
    expect(
      await setRetentionPolicy({
        workspaceId: "ws-1",
        actorId: "owner-1",
        dataClass: "audit_events",
        retentionDays: 100,
      }),
    ).toBe("invalid");
    expect(
      await setRetentionPolicy({
        workspaceId: "ws-1",
        actorId: "owner-1",
        dataClass: "prompts",
        retentionDays: 0,
      }),
    ).toBe("invalid");
    expect(policyUpsert).not.toHaveBeenCalled();
  });
});

describe("pruneAgentRuns", () => {
  it("counts on dry-run and deletes otherwise, scoped to the workspace and cutoff", async () => {
    agentRunCount.mockResolvedValue(3);
    agentRunDeleteMany.mockResolvedValue({ count: 2 });
    const where = { workspaceId: "ws-1", createdAt: { lt: CUTOFF } };

    expect(await pruneAgentRuns({ workspaceId: "ws-1", olderThan: CUTOFF, dryRun: true })).toBe(3);
    expect(agentRunCount).toHaveBeenCalledWith({ where });
    expect(agentRunDeleteMany).not.toHaveBeenCalled();

    expect(await pruneAgentRuns({ workspaceId: "ws-1", olderThan: CUTOFF })).toBe(2);
    expect(agentRunDeleteMany).toHaveBeenCalledWith({ where });
  });
});

describe("pruneCosts", () => {
  it("counts cost entries and AI cost/usage lines on dry-run and sums deletions", async () => {
    costEntryCount.mockResolvedValue(2);
    aiCostLineCount.mockResolvedValue(3);
    aiUsageLineCount.mockResolvedValue(4);
    costEntryDeleteMany.mockResolvedValue({ count: 1 });
    aiCostLineDeleteMany.mockResolvedValue({ count: 2 });
    aiUsageLineDeleteMany.mockResolvedValue({ count: 3 });
    const where = { workspaceId: "ws-1", periodEnd: { lt: CUTOFF } };

    expect(await pruneCosts({ workspaceId: "ws-1", olderThan: CUTOFF, dryRun: true })).toBe(9);
    expect(costEntryCount).toHaveBeenCalledWith({ where });
    expect(aiCostLineCount).toHaveBeenCalledWith({ where });
    expect(aiUsageLineCount).toHaveBeenCalledWith({ where });
    expect(costEntryDeleteMany).not.toHaveBeenCalled();

    expect(await pruneCosts({ workspaceId: "ws-1", olderThan: CUTOFF })).toBe(6);
    expect(costEntryDeleteMany).toHaveBeenCalledWith({ where });
    expect(aiCostLineDeleteMany).toHaveBeenCalledWith({ where });
    expect(aiUsageLineDeleteMany).toHaveBeenCalledWith({ where });
  });
});

describe("pruneFinancialRecords", () => {
  const transactionWhere = {
    workspaceId: "ws-1",
    operationDate: { lt: new Date("2026-11-15T12:00:00.000Z") },
    cashflows: { none: {} },
  };

  it("bounds transactions by operation date and budgets by month, excluding property-linked rows", async () => {
    budgetTransactionCount.mockResolvedValue(2);
    budgetCount.mockResolvedValue(1);
    budgetTransactionFindMany.mockResolvedValue([]);
    budgetTransactionDeleteMany.mockResolvedValue({ count: 2 });
    budgetDeleteMany.mockResolvedValue({ count: 1 });

    expect(
      await pruneFinancialRecords({
        workspaceId: "ws-1",
        olderThan: new Date("2026-11-15T12:00:00.000Z"),
        dryRun: true,
      }),
    ).toBe(3);

    expect(budgetTransactionCount).toHaveBeenCalledWith({ where: transactionWhere });
    expect(budgetCount).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws-1",
        OR: [{ year: { lt: 2026 } }, { year: 2026, month: { lt: 11 } }],
      },
    });
    expect(budgetTransactionFindMany).not.toHaveBeenCalled();
    expect(budgetTransactionDeleteMany).not.toHaveBeenCalled();
    expect(bankIgnoredCreateMany).not.toHaveBeenCalled();

    expect(
      await pruneFinancialRecords({
        workspaceId: "ws-1",
        olderThan: new Date("2026-11-15T12:00:00.000Z"),
      }),
    ).toBe(3);
    expect(budgetTransactionFindMany).toHaveBeenCalledWith({
      where: { ...transactionWhere, externalRef: { startsWith: "finapi:" } },
      select: { externalRef: true },
    });
    expect(budgetTransactionDeleteMany).toHaveBeenCalledWith({ where: transactionWhere });
    expect(budgetDeleteMany).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws-1",
        OR: [{ year: { lt: 2026 } }, { year: 2026, month: { lt: 11 } }],
      },
    });
  });

  it("tombstones purged bank imports so the next sync never re-imports them", async () => {
    budgetTransactionFindMany.mockResolvedValue([
      { externalRef: "finapi:9001:42" },
      { externalRef: "finapi:9001:43" },
      { externalRef: null },
    ]);
    budgetTransactionDeleteMany.mockResolvedValue({ count: 2 });
    budgetDeleteMany.mockResolvedValue({ count: 0 });
    bankIgnoredCreateMany.mockResolvedValue({ count: 2 });

    expect(
      await pruneFinancialRecords({
        workspaceId: "ws-1",
        olderThan: new Date("2026-11-15T12:00:00.000Z"),
      }),
    ).toBe(2);

    expect(bankIgnoredCreateMany).toHaveBeenCalledWith({
      data: [
        { workspaceId: "ws-1", externalRef: "finapi:9001:42", reason: "purged_retention" },
        { workspaceId: "ws-1", externalRef: "finapi:9001:43", reason: "purged_retention" },
      ],
      skipDuplicates: true,
    });
  });
});

describe("pruneAggregates", () => {
  it("counts and deletes Copilot seat and usage days by day", async () => {
    seatCount.mockResolvedValue(2);
    usageCount.mockResolvedValue(3);
    seatDeleteMany.mockResolvedValue({ count: 2 });
    usageDeleteMany.mockResolvedValue({ count: 3 });
    const where = { workspaceId: "ws-1", day: { lt: CUTOFF } };

    expect(await pruneAggregates({ workspaceId: "ws-1", olderThan: CUTOFF, dryRun: true })).toBe(5);
    expect(seatCount).toHaveBeenCalledWith({ where });
    expect(usageCount).toHaveBeenCalledWith({ where });

    expect(await pruneAggregates({ workspaceId: "ws-1", olderThan: CUTOFF })).toBe(5);
    expect(seatDeleteMany).toHaveBeenCalledWith({ where });
    expect(usageDeleteMany).toHaveBeenCalledWith({ where });
  });
});
