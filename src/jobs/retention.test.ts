import { beforeEach, describe, expect, it, vi } from "vitest";

const findManyMock = vi.fn();
const deleteManyMock = vi.fn();
const auditCountMock = vi.fn();
const pruneSyncRunsMock = vi.fn();
const pruneDeliveryHistoryMock = vi.fn();
const pruneAgentRunContentMock = vi.fn();
const pruneAgentRunsMock = vi.fn();
const pruneCostsMock = vi.fn();
const pruneFinancialRecordsMock = vi.fn();
const pruneAggregatesMock = vi.fn();
const recordAuditEventMock = vi.fn();
const transactionMock = vi.fn();

const tx = {
  auditEvent: {
    deleteMany: (...args: unknown[]) => deleteManyMock(...args),
    count: (...args: unknown[]) => auditCountMock(...args),
  },
};

vi.mock("@/lib/db", () => ({
  getPrisma: () => ({
    workspace: { findMany: (...args: unknown[]) => findManyMock(...args) },
    auditEvent: {
      deleteMany: (...args: unknown[]) => deleteManyMock(...args),
      count: (...args: unknown[]) => auditCountMock(...args),
    },
    $transaction: (...args: unknown[]) => transactionMock(...args),
  }),
}));
vi.mock("@/modules/integrations/repository", () => ({
  pruneSyncRuns: (...args: unknown[]) => pruneSyncRunsMock(...args),
  pruneDeliveryHistory: (...args: unknown[]) => pruneDeliveryHistoryMock(...args),
}));
vi.mock("@/modules/privacy/repository", () => ({
  pruneAgentRunContent: (...args: unknown[]) => pruneAgentRunContentMock(...args),
}));
vi.mock("@/modules/retention/repository", () => ({
  pruneAgentRuns: (...args: unknown[]) => pruneAgentRunsMock(...args),
  pruneCosts: (...args: unknown[]) => pruneCostsMock(...args),
  pruneFinancialRecords: (...args: unknown[]) => pruneFinancialRecordsMock(...args),
  pruneAggregates: (...args: unknown[]) => pruneAggregatesMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEvent: (...args: unknown[]) => recordAuditEventMock(...args),
}));

const {
  AGENT_RUN_RETENTION_DAYS,
  AGGREGATE_RETENTION_DAYS,
  AUDIT_RETENTION_DAYS,
  cleanUpAuditEvents,
  cleanUpDeliveryHistory,
  cleanUpSyncRuns,
  COST_RETENTION_DAYS,
  DELIVERY_RETENTION_DAYS,
  EMPTY_RETENTION_COUNTS,
  retentionCutoff,
  runRetention,
  SYNC_RUN_RETENTION_DAYS,
} = await import("./retention");

describe("retentionCutoff", () => {
  it("subtracts the retention window from the current instant", () => {
    const now = new Date(Date.UTC(2026, 9, 5, 12, 0, 0));

    expect(retentionCutoff(now).toISOString()).toBe("2026-07-07T12:00:00.000Z");
    expect(retentionCutoff(now, 30).toISOString()).toBe("2026-09-05T12:00:00.000Z");
  });

  it("defaults to the documented ninety days", () => {
    expect(SYNC_RUN_RETENTION_DAYS).toBe(90);
  });
});

describe("cleanUpSyncRuns", () => {
  beforeEach(() => {
    findManyMock.mockReset().mockResolvedValue([{ id: "ws-owner-1" }, { id: "ws-owner-2" }]);
    pruneSyncRunsMock.mockReset().mockResolvedValueOnce(3).mockResolvedValueOnce(4);
  });

  it("prunes every workspace with the same cutoff and sums the deletions", async () => {
    const now = new Date(Date.UTC(2026, 9, 5));
    const result = await cleanUpSyncRuns({ now });

    expect(pruneSyncRunsMock).toHaveBeenNthCalledWith(1, {
      workspaceId: "ws-owner-1",
      olderThan: retentionCutoff(now),
    });
    expect(pruneSyncRunsMock).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-owner-2",
      olderThan: retentionCutoff(now),
    });
    expect(result).toEqual({ workspaces: 2, deleted: 7 });
  });

  it("is a no-op when no workspace exists yet", async () => {
    findManyMock.mockResolvedValue([]);

    expect(await cleanUpSyncRuns()).toEqual({ workspaces: 0, deleted: 0 });
    expect(pruneSyncRunsMock).not.toHaveBeenCalled();
  });
});

describe("cleanUpAuditEvents", () => {
  beforeEach(() => {
    findManyMock.mockReset().mockResolvedValue([{ id: "ws-owner-1" }, { id: "ws-owner-2" }]);
    deleteManyMock.mockReset().mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 5 });
  });

  it("defaults to one year and deletes only rows older than the cutoff, per workspace", async () => {
    const now = new Date(Date.UTC(2026, 9, 5));
    const result = await cleanUpAuditEvents({ now });

    expect(AUDIT_RETENTION_DAYS).toBe(365);
    expect(deleteManyMock).toHaveBeenNthCalledWith(1, {
      where: {
        workspaceId: "ws-owner-1",
        createdAt: { lt: retentionCutoff(now, AUDIT_RETENTION_DAYS) },
      },
    });
    expect(deleteManyMock).toHaveBeenNthCalledWith(2, {
      where: {
        workspaceId: "ws-owner-2",
        createdAt: { lt: retentionCutoff(now, AUDIT_RETENTION_DAYS) },
      },
    });
    expect(result).toEqual({ workspaces: 2, deleted: 7 });
  });

  it("is a no-op when no workspace exists yet", async () => {
    findManyMock.mockResolvedValue([]);

    expect(await cleanUpAuditEvents()).toEqual({ workspaces: 0, deleted: 0 });
    expect(deleteManyMock).not.toHaveBeenCalled();
  });
});

describe("cleanUpDeliveryHistory", () => {
  it("prunes every workspace at the 13-month cutoff", async () => {
    findManyMock.mockReset().mockResolvedValue([{ id: "ws-1" }, { id: "ws-2" }]);
    pruneDeliveryHistoryMock.mockReset().mockResolvedValueOnce(3).mockResolvedValueOnce(0);
    const now = new Date("2026-10-05T12:00:00.000Z");

    const result = await cleanUpDeliveryHistory({ now });

    expect(DELIVERY_RETENTION_DAYS).toBe(395);
    expect(result).toEqual({ workspaces: 2, deleted: 3 });
    expect(pruneDeliveryHistoryMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: new Date("2025-09-05T12:00:00.000Z"),
    });
  });
});

describe("runRetention", () => {
  const NOW = new Date("2026-12-15T12:00:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
    findManyMock.mockReset().mockResolvedValue([{ id: "ws-1", retentionPolicies: [] }]);
    pruneSyncRunsMock.mockReset().mockResolvedValue(0);
    pruneDeliveryHistoryMock.mockReset().mockResolvedValue(0);
    pruneAgentRunContentMock.mockReset().mockResolvedValue(0);
    pruneAgentRunsMock.mockReset().mockResolvedValue(0);
    pruneCostsMock.mockReset().mockResolvedValue(0);
    pruneFinancialRecordsMock.mockReset().mockResolvedValue(0);
    pruneAggregatesMock.mockReset().mockResolvedValue(0);
    auditCountMock.mockReset().mockResolvedValue(0);
    deleteManyMock.mockReset().mockResolvedValue({ count: 0 });
    recordAuditEventMock.mockReset().mockResolvedValue(undefined);
    transactionMock.mockReset().mockImplementation(async (work: unknown) =>
      typeof work === "function" ? work(tx) : Promise.all(work as Promise<unknown>[]),
    );
  });

  it("applies every default window per class and audits the counts", async () => {
    pruneSyncRunsMock.mockResolvedValue(2);
    pruneDeliveryHistoryMock.mockResolvedValue(3);
    pruneAgentRunsMock.mockResolvedValue(4);
    pruneAgentRunContentMock.mockResolvedValue(5);
    pruneCostsMock.mockResolvedValue(6);
    deleteManyMock.mockResolvedValue({ count: 7 });
    pruneAggregatesMock.mockResolvedValue(8);

    const summary = await runRetention({ now: NOW });

    expect(summary.dryRun).toBe(false);
    expect(summary.totalDeleted).toBe(35);
    expect(summary.totals).toEqual({
      ...EMPTY_RETENTION_COUNTS,
      sync_runs: 2,
      delivery_history: 3,
      agent_runs: 4,
      prompts: 5,
      costs: 6,
      audit_events: 7,
      aggregates: 8,
    });
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(pruneSyncRunsMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, SYNC_RUN_RETENTION_DAYS),
      dryRun: false,
    }, tx);
    expect(pruneDeliveryHistoryMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, DELIVERY_RETENTION_DAYS),
      dryRun: false,
    }, tx);
    expect(pruneAgentRunsMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, AGENT_RUN_RETENTION_DAYS),
      dryRun: false,
    }, tx);
    expect(pruneAgentRunContentMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, 30),
      dryRun: false,
    }, tx);
    expect(pruneCostsMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, COST_RETENTION_DAYS),
      dryRun: false,
    }, tx);
    expect(pruneAggregatesMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, AGGREGATE_RETENTION_DAYS),
      dryRun: false,
    }, tx);
    expect(pruneFinancialRecordsMock).not.toHaveBeenCalled();
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws-1",
        createdAt: { lt: retentionCutoff(NOW, AUDIT_RETENTION_DAYS) },
      },
    });
    expect(recordAuditEventMock).toHaveBeenCalledWith(
      {
        workspaceId: "ws-1",
        actorId: null,
        action: "retention.purge",
        entityType: "RETENTION",
        outcome: "SUCCESS",
        metadata: {
          ...EMPTY_RETENTION_COUNTS,
          sync_runs: 2,
          delivery_history: 3,
          agent_runs: 4,
          prompts: 5,
          costs: 6,
          audit_events: 7,
          aggregates: 8,
        },
      },
      { client: tx },
    );
  });

  it("honours policy overrides, including never and a longer audit window", async () => {
    findManyMock.mockResolvedValue([
      {
        id: "ws-1",
        retentionPolicies: [
          { dataClass: "sync_runs", retentionDays: 30 },
          { dataClass: "prompts", retentionDays: null },
          { dataClass: "financial_records", retentionDays: 3650 },
          { dataClass: "audit_events", retentionDays: 730 },
        ],
      },
    ]);

    const summary = await runRetention({ now: NOW });

    expect(pruneSyncRunsMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, 30),
      dryRun: false,
    }, tx);
    expect(pruneAgentRunContentMock).not.toHaveBeenCalled();
    expect(pruneFinancialRecordsMock).not.toHaveBeenCalled();
    expect(summary.financialSkippedWorkspaces).toBe(1);
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", createdAt: { lt: retentionCutoff(NOW, 730) } },
    });

    await runRetention({ now: NOW, includeFinancial: true });
    expect(pruneFinancialRecordsMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      olderThan: retentionCutoff(NOW, 3650),
      dryRun: false,
    }, tx);
  });

  it("counts on dry-run without deleting anything or writing an audit entry", async () => {
    pruneSyncRunsMock.mockResolvedValue(2);
    pruneAgentRunContentMock.mockResolvedValue(5);
    auditCountMock.mockResolvedValue(7);

    const summary = await runRetention({ now: NOW, dryRun: true });

    expect(summary.dryRun).toBe(true);
    expect(summary.totals.sync_runs).toBe(2);
    expect(summary.totals.prompts).toBe(5);
    expect(summary.totals.audit_events).toBe(7);
    expect(pruneSyncRunsMock).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true }),
    );
    expect(pruneAgentRunContentMock).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true }),
    );
    expect(auditCountMock).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws-1",
        createdAt: { lt: retentionCutoff(NOW, AUDIT_RETENTION_DAYS) },
      },
    });
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(recordAuditEventMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("does not write an audit entry when a workspace's purge fails", async () => {
    pruneSyncRunsMock.mockRejectedValue(new Error("database offline"));

    await expect(runRetention({ now: NOW })).rejects.toThrow("database offline");

    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });

  it("is idempotent: a second run finds nothing and writes no second audit entry", async () => {
    pruneSyncRunsMock.mockResolvedValueOnce(2).mockResolvedValue(0);

    const first = await runRetention({ now: NOW });
    const second = await runRetention({ now: NOW });

    expect(first.totalDeleted).toBe(2);
    expect(second.totalDeleted).toBe(0);
    expect(recordAuditEventMock).toHaveBeenCalledTimes(1);
  });

  it("uses each workspace's own policy and audits each workspace separately", async () => {
    findManyMock.mockResolvedValue([
      { id: "ws-1", retentionPolicies: [{ dataClass: "sync_runs", retentionDays: 10 }] },
      { id: "ws-2", retentionPolicies: [{ dataClass: "sync_runs", retentionDays: 20 }] },
    ]);
    pruneSyncRunsMock.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    const summary = await runRetention({ now: NOW });

    expect(pruneSyncRunsMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workspaceId: "ws-1", olderThan: retentionCutoff(NOW, 10) }),
      tx,
    );
    expect(pruneSyncRunsMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ workspaceId: "ws-2", olderThan: retentionCutoff(NOW, 20) }),
      tx,
    );
    expect(recordAuditEventMock).toHaveBeenCalledTimes(2);
    expect(recordAuditEventMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workspaceId: "ws-1", metadata: expect.objectContaining({ sync_runs: 1 }) }),
      { client: tx },
    );
    expect(recordAuditEventMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ workspaceId: "ws-2", metadata: expect.objectContaining({ sync_runs: 2 }) }),
      { client: tx },
    );
    expect(summary.totalDeleted).toBe(3);
  });

  it("does nothing and writes no audit entry when no workspace exists", async () => {
    findManyMock.mockResolvedValue([]);

    const summary = await runRetention({ now: NOW });

    expect(summary.workspaces).toEqual([]);
    expect(summary.totalDeleted).toBe(0);
    expect(recordAuditEventMock).not.toHaveBeenCalled();
  });
});
