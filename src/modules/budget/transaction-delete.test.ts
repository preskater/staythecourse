import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Deleting an imported bank transaction writes its tombstone in the same database
 * transaction, so the next synchronisation cannot recreate it. CSV references are not
 * tombstoned: only the finAPI namespace is protected.
 */
const findFirst = vi.fn();
const findMany = vi.fn();
const deleteMany = vi.fn();
const tombstoneCreateMany = vi.fn();
const findWorkspaceTransferUnique = vi.fn();
const transaction = vi.fn(async (callback: (tx: unknown) => unknown) =>
  callback(prisma),
);

const prisma = {
  transaction: {
    findFirst: (...args: unknown[]) => findFirst(...args),
    findMany: (...args: unknown[]) => findMany(...args),
    deleteMany: (...args: unknown[]) => deleteMany(...args),
  },
  workspaceTransfer: {
    findUnique: (...args: unknown[]) => findWorkspaceTransferUnique(...args),
  },
  bankIgnoredTransaction: {
    createMany: (...args: unknown[]) => tombstoneCreateMany(...args),
  },
  $transaction: (callback: (tx: unknown) => unknown) => transaction(callback),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { deleteTransaction } = await import("./repository");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };
const WRITABLE = { OR: [{ scope: "SHARED" }, { userId: "user-1" }] };

beforeEach(() => {
  findFirst.mockReset().mockResolvedValue({ transferGroupId: null });
  findMany.mockReset().mockResolvedValue([]);
  deleteMany.mockReset().mockResolvedValue({ count: 1 });
  tombstoneCreateMany.mockReset().mockResolvedValue({ count: 1 });
  findWorkspaceTransferUnique.mockReset().mockResolvedValue(null);
  transaction.mockClear();
});

describe("deleteTransaction — bank tombstones", () => {
  it("writes a tombstone for a deleted finAPI transaction in the same transaction", async () => {
    findMany.mockResolvedValue([
      { externalRef: "finapi:9001:42" },
      { externalRef: "import:csv-row" },
      { externalRef: null },
    ]);

    const result = await deleteTransaction(VIEWER, "tx-1");

    expect(result).toEqual({ deleted: true, deletedCount: 1, grouped: false });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: "tx-1", workspaceId: "ws-1", ...WRITABLE },
    });
    expect(tombstoneCreateMany).toHaveBeenCalledWith({
      data: [
        {
          workspaceId: "ws-1",
          externalRef: "finapi:9001:42",
          reason: "deleted_imported",
        },
      ],
      skipDuplicates: true,
    });
  });

  it("tombstones every imported leg of a deleted transfer group", async () => {
    findFirst.mockResolvedValue({ transferGroupId: "group-1" });
    findMany.mockResolvedValue([
      { externalRef: "finapi:9001:42" },
      { externalRef: "finapi:9001:43" },
    ]);
    deleteMany.mockResolvedValue({ count: 2 });

    const result = await deleteTransaction(VIEWER, "tx-leg-1");

    expect(result).toEqual({ deleted: true, deletedCount: 2, grouped: true });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", transferGroupId: "group-1", ...WRITABLE },
    });
    expect(tombstoneCreateMany).toHaveBeenCalledWith({
      data: [
        { workspaceId: "ws-1", externalRef: "finapi:9001:42", reason: "deleted_imported" },
        { workspaceId: "ws-1", externalRef: "finapi:9001:43", reason: "deleted_imported" },
      ],
      skipDuplicates: true,
    });
  });

  it("does not tombstone a CSV import reference", async () => {
    findMany.mockResolvedValue([{ externalRef: "import:csv-row" }]);

    await deleteTransaction(VIEWER, "tx-1");

    expect(tombstoneCreateMany).not.toHaveBeenCalled();
  });

  it("never deletes one leg of a typed cross-workspace transfer here", async () => {
    findFirst.mockResolvedValue({ transferGroupId: "group-1" });
    findWorkspaceTransferUnique.mockResolvedValue({ id: "group-1" });

    await expect(deleteTransaction(VIEWER, "tx-leg-1")).resolves.toEqual({
      deleted: false,
      deletedCount: 0,
      grouped: true,
    });
    // The pair is deleted by deleteWorkspaceTransfer after both workspaces are authorised.
    expect(transaction).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("writes nothing for an unknown or foreign transaction", async () => {
    findFirst.mockResolvedValue(null);

    await expect(deleteTransaction(VIEWER, "tx-other")).resolves.toEqual({
      deleted: false,
      deletedCount: 0,
      grouped: false,
    });
    expect(transaction).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(tombstoneCreateMany).not.toHaveBeenCalled();
  });
});
