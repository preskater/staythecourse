import { beforeEach, describe, expect, it, vi } from "vitest";

const workspaceFindFirst = vi.fn();
const workspaceUpdate = vi.fn();
const memberFindUnique = vi.fn();
const integrationFindMany = vi.fn();
const integrationFindFirst = vi.fn();
const integrationUpdateMany = vi.fn();
const aiFindMany = vi.fn();
const aiFindFirst = vi.fn();
const aiUpdateMany = vi.fn();
const contentCount = vi.fn();
const contentAggregate = vi.fn();
const contentDeleteMany = vi.fn();
const contentUpsert = vi.fn();
const queryRaw = vi.fn();
const transaction = vi.fn();

const prisma = {
  workspace: { findFirst: workspaceFindFirst, update: workspaceUpdate },
  workspaceMember: { findUnique: memberFindUnique },
  integrationConnection: {
    findMany: integrationFindMany,
    findFirst: integrationFindFirst,
    updateMany: integrationUpdateMany,
  },
  aiProviderConnection: {
    findMany: aiFindMany,
    findFirst: aiFindFirst,
    updateMany: aiUpdateMany,
  },
  agentRunContent: {
    count: contentCount,
    aggregate: contentAggregate,
    deleteMany: contentDeleteMany,
    upsert: contentUpsert,
  },
  $queryRaw: queryRaw,
  $transaction: transaction,
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  deleteWorkspaceCapturedContent,
  isConnectionContentConsentGranted,
  isWorkspaceContentConsentGranted,
  lockWorkspaceContentConsent,
  pruneAgentRunContent,
  readConsentState,
  saveAgentRunContent,
  setConnectionContentConsent,
  setWorkspaceContentConsent,
} = await import("./repository");

const NOW = new Date("2026-12-15T10:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  transaction.mockImplementation(async (work: unknown) =>
    typeof work === "function" ? work(prisma) : Promise.all(work as Promise<unknown>[]),
  );
});

describe("readConsentState", () => {
  it("returns consent flags and content counters, never captured text", async () => {
    workspaceFindFirst.mockResolvedValue({ contentCaptureConsent: true });
    integrationFindMany.mockResolvedValue([
      { id: "int-1", provider: "GITHUB", instanceUrl: "", contentCaptureConsent: false },
    ]);
    aiFindMany.mockResolvedValue([
      {
        id: "ai-1",
        provider: "OPENAI",
        instanceUrl: "",
        accountLabel: "Organisation fictive",
        contentCaptureConsent: true,
      },
    ]);
    contentCount.mockResolvedValue(3);
    contentAggregate.mockResolvedValue({ _max: { capturedAt: NOW } });

    const state = await readConsentState("ws-1");

    expect(state).toEqual({
      workspaceConsent: true,
      integrationConnections: [
        { id: "int-1", provider: "GITHUB", instanceUrl: "", contentCaptureConsent: false },
      ],
      aiConnections: [
        {
          id: "ai-1",
          provider: "OPENAI",
          instanceUrl: "",
          accountLabel: "Organisation fictive",
          contentCaptureConsent: true,
        },
      ],
      capturedContent: { count: 3, lastCapturedAt: NOW },
    });
    expect(JSON.stringify([workspaceFindFirst.mock.calls, aiFindMany.mock.calls, contentCount.mock.calls])).not.toMatch(
      /prompt|completion/,
    );
  });

  it("defaults to no consent and no content when the workspace row is absent", async () => {
    workspaceFindFirst.mockResolvedValue(null);
    integrationFindMany.mockResolvedValue([]);
    aiFindMany.mockResolvedValue([]);
    contentCount.mockResolvedValue(0);
    contentAggregate.mockResolvedValue({ _max: { capturedAt: null } });

    const state = await readConsentState("ws-1");

    expect(state.workspaceConsent).toBe(false);
    expect(state.capturedContent).toEqual({ count: 0, lastCapturedAt: null });
  });
});

describe("isWorkspaceContentConsentGranted", () => {
  it("is true only for an explicit true flag", async () => {
    workspaceFindFirst.mockResolvedValue({ contentCaptureConsent: true });
    expect(await isWorkspaceContentConsentGranted(prisma as never, "ws-1")).toBe(true);

    workspaceFindFirst.mockResolvedValue({ contentCaptureConsent: false });
    expect(await isWorkspaceContentConsentGranted(prisma as never, "ws-1")).toBe(false);

    workspaceFindFirst.mockResolvedValue(null);
    expect(await isWorkspaceContentConsentGranted(prisma as never, "ws-1")).toBe(false);
  });
});

describe("isConnectionContentConsentGranted", () => {
  it("reads the workspace-scoped connection flag for each connection kind", async () => {
    integrationFindFirst.mockResolvedValue({ contentCaptureConsent: true });
    expect(
      await isConnectionContentConsentGranted(prisma as never, {
        workspaceId: "ws-1",
        kind: "INTEGRATION",
        connectionId: "int-1",
      }),
    ).toBe(true);
    expect(integrationFindFirst).toHaveBeenCalledWith({
      where: { id: "int-1", workspaceId: "ws-1" },
      select: { contentCaptureConsent: true },
    });

    aiFindFirst.mockResolvedValue({ contentCaptureConsent: false });
    expect(
      await isConnectionContentConsentGranted(prisma as never, {
        workspaceId: "ws-1",
        kind: "AI_CONNECTION",
        connectionId: "ai-1",
      }),
    ).toBe(false);
    expect(aiFindFirst).toHaveBeenCalledWith({
      where: { id: "ai-1", workspaceId: "ws-1" },
      select: { contentCaptureConsent: true },
    });
  });

  it("reads a missing or foreign connection as no consent", async () => {
    integrationFindFirst.mockResolvedValue(null);
    expect(
      await isConnectionContentConsentGranted(prisma as never, {
        workspaceId: "ws-1",
        kind: "INTEGRATION",
        connectionId: "foreign",
      }),
    ).toBe(false);
    expect(
      await isConnectionContentConsentGranted(prisma as never, {
        workspaceId: "ws-1",
        kind: "BANK" as never,
        connectionId: "x",
      }),
    ).toBe(false);
  });
});

describe("lockWorkspaceContentConsent", () => {
  it("issues a parameterised workspace row lock", async () => {
    await lockWorkspaceContentConsent(prisma as never, "ws-1");
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe("saveAgentRunContent", () => {
  it("writes provided fields only, leaving an omitted field untouched on update", async () => {
    await saveAgentRunContent(prisma as never, {
      workspaceId: "ws-1",
      runId: "run-1",
      content: { prompt: "Hello" },
    });

    expect(contentUpsert).toHaveBeenCalledWith({
      where: { runId: "run-1" },
      create: { workspaceId: "ws-1", runId: "run-1", prompt: "Hello" },
      update: { prompt: "Hello" },
    });
  });
});

describe("setWorkspaceContentConsent", () => {
  it("lets the owner enable consent without deleting anything", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });

    expect(
      await setWorkspaceContentConsent({ workspaceId: "ws-1", actorId: "owner-1", enabled: true }),
    ).toEqual({ status: "ok", deleted: 0 });

    expect(workspaceUpdate).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { contentCaptureConsent: true },
    });
    expect(contentDeleteMany).not.toHaveBeenCalled();
  });

  it("deletes every captured content row in the same transaction on opt-out", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });
    contentDeleteMany.mockResolvedValue({ count: 4 });

    expect(
      await setWorkspaceContentConsent({ workspaceId: "ws-1", actorId: "owner-1", enabled: false }),
    ).toEqual({ status: "ok", deleted: 4 });

    expect(workspaceUpdate).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { contentCaptureConsent: false },
    });
    expect(contentDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1" } });
  });

  it("locks the workspace row before toggling or deleting content", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });
    contentDeleteMany.mockResolvedValue({ count: 0 });
    queryRaw.mockClear();

    await setWorkspaceContentConsent({ workspaceId: "ws-1", actorId: "owner-1", enabled: false });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(workspaceUpdate.mock.invocationCallOrder[0]).toBeGreaterThan(
      queryRaw.mock.invocationCallOrder[0],
    );
  });

  it("refuses non-owners without writing", async () => {
    memberFindUnique.mockResolvedValue({ role: "ADMIN" });

    expect(
      await setWorkspaceContentConsent({ workspaceId: "ws-1", actorId: "admin-1", enabled: false }),
    ).toEqual({ status: "forbidden" });
    expect(workspaceUpdate).not.toHaveBeenCalled();
    expect(contentDeleteMany).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("rejects a non-boolean flag before any query", async () => {
    expect(
      await setWorkspaceContentConsent({
        workspaceId: "ws-1",
        actorId: "owner-1",
        enabled: "yes" as never,
      }),
    ).toEqual({ status: "invalid" });
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("setConnectionContentConsent", () => {
  it("updates an integration connection scoped to the workspace", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });
    integrationUpdateMany.mockResolvedValue({ count: 1 });

    expect(
      await setConnectionContentConsent({
        workspaceId: "ws-1",
        actorId: "owner-1",
        kind: "INTEGRATION",
        connectionId: "int-1",
        enabled: true,
      }),
    ).toBe("ok");
    expect(integrationUpdateMany).toHaveBeenCalledWith({
      where: { id: "int-1", workspaceId: "ws-1" },
      data: { contentCaptureConsent: true },
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("updates an AI connection and reports a foreign id as not found", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });
    aiUpdateMany.mockResolvedValue({ count: 0 });

    expect(
      await setConnectionContentConsent({
        workspaceId: "ws-1",
        actorId: "owner-1",
        kind: "AI_CONNECTION",
        connectionId: "ai-foreign",
        enabled: false,
      }),
    ).toBe("not_found");
    expect(aiUpdateMany).toHaveBeenCalledWith({
      where: { id: "ai-foreign", workspaceId: "ws-1" },
      data: { contentCaptureConsent: false },
    });
  });

  it("refuses non-owners and unknown kinds without updating a connection", async () => {
    memberFindUnique.mockResolvedValue({ role: "MEMBER" });
    expect(
      await setConnectionContentConsent({
        workspaceId: "ws-1",
        actorId: "member-1",
        kind: "INTEGRATION",
        connectionId: "int-1",
        enabled: true,
      }),
    ).toBe("forbidden");

    memberFindUnique.mockResolvedValue({ role: "OWNER" });
    expect(
      await setConnectionContentConsent({
        workspaceId: "ws-1",
        actorId: "owner-1",
        kind: "BANK" as never,
        connectionId: "int-1",
        enabled: true,
      }),
    ).toBe("invalid");
    expect(integrationUpdateMany).not.toHaveBeenCalled();
    expect(aiUpdateMany).not.toHaveBeenCalled();
  });
});

describe("deleteWorkspaceCapturedContent", () => {
  it("deletes all captured content of the workspace for the owner", async () => {
    memberFindUnique.mockResolvedValue({ role: "OWNER" });
    contentDeleteMany.mockResolvedValue({ count: 7 });

    expect(await deleteWorkspaceCapturedContent({ workspaceId: "ws-1", actorId: "owner-1" })).toEqual({
      status: "ok",
      deleted: 7,
    });
    expect(contentDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1" } });
  });

  it("refuses non-owners without deleting", async () => {
    memberFindUnique.mockResolvedValue({ role: "ADMIN" });

    expect(await deleteWorkspaceCapturedContent({ workspaceId: "ws-1", actorId: "admin-1" })).toEqual({
      status: "forbidden",
    });
    expect(contentDeleteMany).not.toHaveBeenCalled();
  });
});

describe("pruneAgentRunContent", () => {
  it("deletes captured content older than the cutoff, workspace-scoped, and counts on dry-run", async () => {
    contentCount.mockResolvedValue(4);
    contentDeleteMany.mockResolvedValue({ count: 3 });
    const cutoff = new Date("2026-11-15T12:00:00.000Z");
    const where = { workspaceId: "ws-1", capturedAt: { lt: cutoff } };

    expect(await pruneAgentRunContent({ workspaceId: "ws-1", olderThan: cutoff, dryRun: true })).toBe(4);
    expect(contentCount).toHaveBeenCalledWith({ where });
    expect(contentDeleteMany).not.toHaveBeenCalled();

    expect(await pruneAgentRunContent({ workspaceId: "ws-1", olderThan: cutoff })).toBe(3);
    expect(contentDeleteMany).toHaveBeenCalledWith({ where });
  });
});
