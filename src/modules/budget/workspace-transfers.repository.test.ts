import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Cross-workspace transfers: the typed record and both legs are written and deleted
 * together, in one database transaction. The database is mocked: what matters is the
 * data handed to it and that the three writes share a single transaction.
 */
const workspaceTransferCreate = vi.fn();
const workspaceTransferFindFirst = vi.fn();
const workspaceTransferFindMany = vi.fn();
const workspaceTransferDeleteMany = vi.fn();
const transactionCreate = vi.fn();
const transactionFindMany = vi.fn();
const transactionDeleteMany = vi.fn();
const tombstoneCreateMany = vi.fn();
const transactionMock = vi.fn(async (work: unknown) => {
  if (typeof work === "function") {
    return (work as (tx: unknown) => unknown)(prisma);
  }
  return Promise.all(work as Promise<unknown>[]);
});

const prisma = {
  workspaceTransfer: {
    create: (...args: unknown[]) => workspaceTransferCreate(...args),
    findFirst: (...args: unknown[]) => workspaceTransferFindFirst(...args),
    findMany: (...args: unknown[]) => workspaceTransferFindMany(...args),
    deleteMany: (...args: unknown[]) => workspaceTransferDeleteMany(...args),
  },
  transaction: {
    create: (...args: unknown[]) => transactionCreate(...args),
    findMany: (...args: unknown[]) => transactionFindMany(...args),
    deleteMany: (...args: unknown[]) => transactionDeleteMany(...args),
  },
  bankIgnoredTransaction: {
    createMany: (...args: unknown[]) => tombstoneCreateMany(...args),
  },
  $transaction: (work: unknown) => transactionMock(work),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  createWorkspaceTransfer,
  deleteWorkspaceTransfer,
  findWorkspaceTransfer,
  listWorkspaceTransferFlows,
  listWorkspaceTransferLegs,
} = await import("./workspace-transfers.repository");

const VIEWER = { workspaceId: "ws-company", userId: "user-1" };
const WRITABLE = { OR: [{ scope: "SHARED" }, { userId: "user-1" }] };
const DAY = new Date("2026-11-20T00:00:00.000Z");

const CREATE_INPUT = {
  userId: "user-1",
  flow: "COMPENSATION" as const,
  fromWorkspaceId: "ws-company",
  toWorkspaceId: "ws-personal",
  fromAccountId: "acct-company",
  toAccountId: "acct-personal",
  currency: "EUR" as const,
  amount: new Decimal("500.00"),
  operationDate: DAY,
  sourceLabel: " Virement vers Compte perso ",
  destinationLabel: "Virement depuis Compte pro",
  notes: null,
};

beforeEach(() => {
  workspaceTransferCreate.mockReset().mockResolvedValue({ id: "group-1" });
  workspaceTransferFindFirst.mockReset();
  workspaceTransferFindMany.mockReset().mockResolvedValue([]);
  workspaceTransferDeleteMany.mockReset().mockResolvedValue({ count: 1 });
  transactionCreate.mockReset();
  transactionFindMany.mockReset().mockResolvedValue([]);
  transactionDeleteMany.mockReset().mockResolvedValue({ count: 2 });
  tombstoneCreateMany.mockReset().mockResolvedValue({ count: 0 });
  transactionMock.mockClear();
});

describe("createWorkspaceTransfer", () => {
  it("writes the typed record and both signed legs in a single transaction", async () => {
    transactionCreate
      .mockResolvedValueOnce({ id: "tx-out" })
      .mockResolvedValueOnce({ id: "tx-in" });

    const result = await createWorkspaceTransfer(CREATE_INPUT);

    expect(transactionMock).toHaveBeenCalledTimes(1);
    const groupId = result.groupId;
    expect(result.transactionIds).toEqual(["tx-out", "tx-in"]);

    expect(workspaceTransferCreate).toHaveBeenCalledWith({
      data: {
        id: groupId,
        flow: "COMPENSATION",
        fromWorkspaceId: "ws-company",
        toWorkspaceId: "ws-personal",
        userId: "user-1",
      },
      select: { id: true },
    });

    const shared = {
      userId: "user-1",
      scope: "PRIVATE",
      categoryId: null,
      type: "TRANSFER",
      currency: "EUR",
      operationDate: DAY,
      notes: null,
      externalRef: null,
      transferGroupId: groupId,
    };
    expect(transactionCreate.mock.calls[0][0]).toEqual({
      data: {
        ...shared,
        workspaceId: "ws-company",
        accountId: "acct-company",
        label: "Virement vers Compte perso",
        amount: "-500.00",
      },
      select: { id: true },
    });
    expect(transactionCreate.mock.calls[1][0]).toEqual({
      data: {
        ...shared,
        workspaceId: "ws-personal",
        accountId: "acct-personal",
        label: "Virement depuis Compte pro",
        amount: "500.00",
      },
      select: { id: true },
    });
  });

  it("lets a failed leg fail the whole write", async () => {
    transactionCreate
      .mockRejectedValueOnce(new Error("foreign key"))
      .mockResolvedValueOnce({ id: "tx-in" });

    await expect(createWorkspaceTransfer(CREATE_INPUT)).rejects.toThrow("foreign key");
    expect(transactionMock).toHaveBeenCalledTimes(1);
  });
});

describe("findWorkspaceTransfer", () => {
  it("matches on either side of the pair", async () => {
    workspaceTransferFindFirst.mockResolvedValue({
      id: "group-1",
      flow: "WITHDRAWAL",
      fromWorkspaceId: "ws-company",
      toWorkspaceId: "ws-personal",
      userId: "user-1",
      createdAt: DAY,
    });

    const found = await findWorkspaceTransfer(VIEWER, "group-1");

    expect(workspaceTransferFindFirst).toHaveBeenCalledWith({
      where: {
        id: "group-1",
        OR: [{ fromWorkspaceId: "ws-company" }, { toWorkspaceId: "ws-company" }],
      },
      select: {
        id: true,
        flow: true,
        fromWorkspaceId: true,
        toWorkspaceId: true,
        userId: true,
        createdAt: true,
      },
    });
    expect(found?.flow).toBe("WITHDRAWAL");
  });
});

describe("listWorkspaceTransferLegs", () => {
  it("returns only the legs the viewer can write", async () => {
    transactionFindMany.mockResolvedValue([
      { id: "tx-out", workspaceId: "ws-company", scope: "PRIVATE", externalRef: null },
      { id: "tx-in", workspaceId: "ws-personal", scope: "PRIVATE", externalRef: null },
    ]);

    const legs = await listWorkspaceTransferLegs(VIEWER, "group-1");

    expect(transactionFindMany).toHaveBeenCalledWith({
      where: { transferGroupId: "group-1", ...WRITABLE },
      select: { id: true, workspaceId: true, scope: true, externalRef: true },
    });
    expect(legs).toHaveLength(2);
  });
});

describe("deleteWorkspaceTransfer", () => {
  it("deletes both legs and the typed record in one transaction", async () => {
    transactionFindMany.mockResolvedValue([
      { workspaceId: "ws-company", externalRef: null },
      { workspaceId: "ws-personal", externalRef: null },
    ]);

    const result = await deleteWorkspaceTransfer(VIEWER, "group-1");

    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ deleted: true, deletedCount: 2 });
    expect(workspaceTransferDeleteMany).toHaveBeenCalledWith({
      where: { id: "group-1" },
    });
    expect(transactionDeleteMany).toHaveBeenCalledWith({
      where: { transferGroupId: "group-1", ...WRITABLE },
    });
    expect(tombstoneCreateMany).not.toHaveBeenCalled();
  });

  it("refuses when the pair is not exactly two writable legs", async () => {
    transactionFindMany.mockResolvedValue([
      { workspaceId: "ws-company", externalRef: null },
    ]);

    const result = await deleteWorkspaceTransfer(VIEWER, "group-1");

    expect(result).toEqual({ deleted: false, deletedCount: 0 });
    expect(workspaceTransferDeleteMany).not.toHaveBeenCalled();
    expect(transactionDeleteMany).not.toHaveBeenCalled();
  });

  it("tombstones a finAPI reference under the workspace of its own leg", async () => {
    transactionFindMany.mockResolvedValue([
      { workspaceId: "ws-company", externalRef: "finapi:9001:42" },
      { workspaceId: "ws-personal", externalRef: null },
    ]);

    await deleteWorkspaceTransfer(VIEWER, "group-1");

    expect(tombstoneCreateMany).toHaveBeenCalledWith({
      data: [
        { workspaceId: "ws-company", externalRef: "finapi:9001:42", reason: "deleted_imported" },
      ],
      skipDuplicates: true,
    });
  });
});

describe("listWorkspaceTransferFlows", () => {
  it("maps group ids to their flow, scoped to the workspace", async () => {
    workspaceTransferFindMany.mockResolvedValue([
      { id: "group-1", flow: "CONTRIBUTION" },
    ]);

    const flows = await listWorkspaceTransferFlows("ws-company", ["group-1", "group-internal"]);

    expect(workspaceTransferFindMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["group-1", "group-internal"] },
        OR: [{ fromWorkspaceId: "ws-company" }, { toWorkspaceId: "ws-company" }],
      },
      select: { id: true, flow: true },
    });
    expect(flows.get("group-1")).toBe("CONTRIBUTION");
    expect(flows.has("group-internal")).toBe(false);
  });

  it("returns an empty map without querying when there is no group", async () => {
    const flows = await listWorkspaceTransferFlows("ws-company", []);

    expect(flows.size).toBe(0);
    expect(workspaceTransferFindMany).not.toHaveBeenCalled();
  });
});
