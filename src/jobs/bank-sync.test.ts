import { beforeEach, describe, expect, it, vi } from "vitest";

const findConnectionWorkspaceMock = vi.fn();
const listConnectionsForScheduledSyncMock = vi.fn();
const runBankSyncMock = vi.fn();
const moduleAvailabilityMock = vi.fn();

vi.mock("@/modules/catalog/repository", () => ({
  readWorkspaceModuleAvailability: (...args: unknown[]) => moduleAvailabilityMock(...args),
}));

vi.mock("@/modules/bank/repository", () => ({
  findConnectionWorkspace: (...args: unknown[]) =>
    findConnectionWorkspaceMock(...args),
  listConnectionsForScheduledSync: (...args: unknown[]) =>
    listConnectionsForScheduledSyncMock(...args),
}));

vi.mock("@/modules/bank/sync", () => ({
  synchroniseBankConnection: (...args: unknown[]) => runBankSyncMock(...args),
}));

const { synchroniseAllBankConnections, synchroniseBankConnection } = await import(
  "./bank-sync"
);

const counters = {
  fetched: 2,
  created: 1,
  skippedDuplicates: 1,
  skippedPending: 0,
  skippedIgnored: 0,
  rejected: 0,
  failed: 0,
  changed: 0,
  duplicateScanTruncated: false,
};

const NOW = new Date("2026-11-30T10:00:00Z");

beforeEach(() => {
  findConnectionWorkspaceMock.mockReset().mockResolvedValue(null);
  listConnectionsForScheduledSyncMock.mockReset().mockResolvedValue([]);
  moduleAvailabilityMock.mockReset().mockResolvedValue("AVAILABLE");
  runBankSyncMock.mockReset().mockResolvedValue({
    status: "SYNCHRONISED",
    counters,
    lastSyncedAt: NOW,
  });
});

describe("job entry point", () => {
  it("looks up the workspace and runs one scheduled connection", async () => {
    findConnectionWorkspaceMock.mockResolvedValue({
      id: "conn-1",
      workspaceId: "ws-1",
    });

    await expect(synchroniseBankConnection("conn-1")).resolves.toMatchObject({
      status: "SYNCHRONISED",
    });
    expect(runBankSyncMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      connectionId: "conn-1",
      dependencies: { trigger: "scheduled", actorId: null },
    });
  });

  it("skips an unknown connection without reading finAPI", async () => {
    await expect(synchroniseBankConnection("conn-other")).resolves.toEqual({
      status: "SKIPPED",
      reason: "NOT_FOUND",
    });
    expect(runBankSyncMock).not.toHaveBeenCalled();
  });

  it("runs the eligible connections one at a time, in order", async () => {
    listConnectionsForScheduledSyncMock.mockResolvedValue([
      { id: "conn-1", workspaceId: "ws-1" },
      { id: "conn-2", workspaceId: "ws-2" },
    ]);
    runBankSyncMock
      .mockResolvedValueOnce({
        status: "SYNCHRONISED",
        counters,
        lastSyncedAt: NOW,
      })
      .mockResolvedValueOnce({
        status: "SKIPPED",
        reason: "REAUTH_REQUIRED",
      });

    const results = await synchroniseAllBankConnections({ now: NOW });

    expect(listConnectionsForScheduledSyncMock).toHaveBeenCalledWith(NOW);
    expect(runBankSyncMock.mock.calls).toEqual([
      [
        {
          workspaceId: "ws-1",
          connectionId: "conn-1",
          dependencies: { now: NOW, trigger: "scheduled", actorId: null },
        },
      ],
      [
        {
          workspaceId: "ws-2",
          connectionId: "conn-2",
          dependencies: { now: NOW, trigger: "scheduled", actorId: null },
        },
      ],
    ]);
    expect(results).toEqual([
      { status: "SYNCHRONISED", counters, lastSyncedAt: NOW },
      { status: "SKIPPED", reason: "REAUTH_REQUIRED" },
    ]);
  });

  it("returns an empty result when no connection is eligible", async () => {
    await expect(synchroniseAllBankConnections({ now: NOW })).resolves.toEqual([]);
    expect(runBankSyncMock).not.toHaveBeenCalled();
  });

  it.each(["MODULE_DISABLED", "NOT_ENTITLED"] as const)(
    "skips a %s workspace without calling the bank flow",
    async (reason) => {
      moduleAvailabilityMock.mockResolvedValue(reason);
      findConnectionWorkspaceMock.mockResolvedValue({ id: "conn-1", workspaceId: "ws-1" });
      listConnectionsForScheduledSyncMock.mockResolvedValue([{ id: "conn-1", workspaceId: "ws-1" }]);

      await expect(synchroniseBankConnection("conn-1")).resolves.toEqual({
        status: "SKIPPED",
        reason,
      });
      await expect(synchroniseAllBankConnections({ now: NOW })).resolves.toEqual([
        { status: "SKIPPED", reason },
      ]);
      expect(runBankSyncMock).not.toHaveBeenCalled();
    },
  );

  it("checks budget availability per workspace once in a batch", async () => {
    listConnectionsForScheduledSyncMock.mockResolvedValue([
      { id: "conn-1", workspaceId: "ws-1" },
      { id: "conn-2", workspaceId: "ws-1" },
    ]);
    moduleAvailabilityMock.mockResolvedValue("AVAILABLE");

    await synchroniseAllBankConnections({ now: NOW });

    expect(moduleAvailabilityMock).toHaveBeenCalledTimes(1);
    expect(runBankSyncMock).toHaveBeenCalledTimes(2);
  });
});
