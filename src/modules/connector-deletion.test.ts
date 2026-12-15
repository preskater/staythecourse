import { beforeEach, describe, expect, it, vi } from "vitest";

const integrationFindFirst = vi.fn();
const integrationDeleteMany = vi.fn();
const agentRunPullRequestCount = vi.fn();
const costEntryCount = vi.fn();
const agentRunCount = vi.fn();
const aiConnectionFindFirst = vi.fn();
const aiConnectionDeleteMany = vi.fn();
const aiCostLineCount = vi.fn();
const aiUsageLineCount = vi.fn();
const bankConnectionFindFirst = vi.fn();
const bankConnectionDeleteMany = vi.fn();
const transactionCount = vi.fn();

const prisma = {
  integrationConnection: { findFirst: integrationFindFirst, deleteMany: integrationDeleteMany },
  agentRunPullRequest: { count: agentRunPullRequestCount },
  costEntry: { count: costEntryCount },
  agentRun: { count: agentRunCount },
  aiProviderConnection: { findFirst: aiConnectionFindFirst, deleteMany: aiConnectionDeleteMany },
  aiCostLine: { count: aiCostLineCount },
  aiUsageLine: { count: aiUsageLineCount },
  bankConnection: { findFirst: bankConnectionFindFirst, deleteMany: bankConnectionDeleteMany },
  transaction: { count: transactionCount },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  deleteIntegrationConnection,
  getIntegrationDeletionImpact,
} = await import("@/modules/integrations/repository");
const {
  deleteAiConnection,
  getAiConnectionDeletionImpact,
} = await import("@/modules/ai-costs/connections.repository");
const {
  deleteBankConnectionRecord,
  getBankDeletionImpact,
} = await import("@/modules/bank/repository");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("integration connection deletion impact", () => {
  const row = {
    id: "int-1",
    provider: "GITHUB",
    instanceUrl: "",
    externalOwner: "acme",
    credentialsCiphertext: "ciphertext",
    _count: {
      snapshots: 3,
      issues: 4,
      milestones: 2,
      cacheEntries: 5,
      ciRuns: 6,
      ciJobs: 7,
      actionsBilling: 1,
      actionsUsage: 2,
      ciUsage: 3,
      ciMinuteRates: 2,
      timeEntries: 8,
      syncRuns: 9,
      pullRequests: 10,
      releases: 11,
      deployments: 12,
      timeEntrySnapshots: 13,
    },
  };

  it("counts cascaded provider data and what stays in the ledger/runs", async () => {
    integrationFindFirst.mockResolvedValue(row);
    agentRunPullRequestCount.mockResolvedValue(4);
    costEntryCount.mockResolvedValue(100);
    agentRunCount.mockResolvedValue(20);

    const impact = await getIntegrationDeletionImpact("ws-1", "int-1");

    expect(integrationFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "int-1", workspaceId: "ws-1" } }),
    );
    expect(impact).toMatchObject({
      connection: { id: "int-1", provider: "GITHUB", hasStoredToken: true },
      deleted: {
        projects: 3,
        issues: 4,
        pullRequests: 10,
        timeEntries: 8,
        cacheEntries: 5,
        syncRuns: 9,
      },
      deletedTotal: 3 + 4 + 2 + 10 + 11 + 12 + 6 + 7 + 1 + 2 + 3 + 2 + 8 + 13 + 5 + 9,
      agentRunLinksRemoved: 4,
      kept: { costEntries: 100, agentRuns: 20 },
    });
  });

  it("returns null for a foreign or missing connection", async () => {
    integrationFindFirst.mockResolvedValue(null);

    expect(await getIntegrationDeletionImpact("ws-1", "foreign")).toBeNull();
  });

  it("deletes only the workspace-scoped connection row", async () => {
    integrationDeleteMany.mockResolvedValue({ count: 1 });
    expect(await deleteIntegrationConnection({ workspaceId: "ws-1", connectionId: "int-1" })).toBe(true);
    expect(integrationDeleteMany).toHaveBeenCalledWith({
      where: { id: "int-1", workspaceId: "ws-1" },
    });

    integrationDeleteMany.mockResolvedValue({ count: 0 });
    expect(await deleteIntegrationConnection({ workspaceId: "ws-1", connectionId: "foreign" })).toBe(false);
  });
});

describe("AI connection deletion impact", () => {
  it("counts the connection deleted and imported lines kept", async () => {
    aiConnectionFindFirst.mockResolvedValue({
      id: "ai-1",
      provider: "OPENAI",
      instanceUrl: "",
      accountLabel: "Organisation",
      status: "VALID",
      credentialsCiphertext: "ciphertext",
      revokedAt: null,
    });
    aiCostLineCount.mockResolvedValue(12);
    aiUsageLineCount.mockResolvedValue(8);

    const impact = await getAiConnectionDeletionImpact("ws-1", "ai-1");

    expect(impact).toMatchObject({
      connection: {
        id: "ai-1",
        provider: "OPENAI",
        accountLabel: "Organisation",
        status: "VALID",
        hasCredential: true,
        revokedAt: null,
      },
      deleted: { connection: 1 },
      kept: { costLines: 12, usageLines: 8 },
    });
    expect(aiCostLineCount).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", connectionKey: "ai-1" },
    });
    expect(aiUsageLineCount).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", connectionKey: "ai-1" },
    });
  });

  it("returns null for a foreign connection and deletes workspace-scoped rows", async () => {
    aiConnectionFindFirst.mockResolvedValue(null);
    expect(await getAiConnectionDeletionImpact("ws-1", "foreign")).toBeNull();

    aiConnectionDeleteMany.mockResolvedValue({ count: 1 });
    expect(await deleteAiConnection("ws-1", "ai-1")).toBe(true);
    expect(aiConnectionDeleteMany).toHaveBeenCalledWith({
      where: { id: "ai-1", workspaceId: "ws-1" },
    });
  });
});

describe("bank connection deletion impact", () => {
  it("reports provider revocation need, links removed and imported history kept", async () => {
    bankConnectionFindFirst.mockResolvedValue({
      id: "bank-1",
      bankName: "Banque Fictive",
      status: "CONNECTED",
      externalConnectionId: "ext-1",
      lastSyncedAt: new Date("2026-12-15T08:00:00Z"),
      identity: { connectionId: "bank-1" },
      accountLinks: [{ accountId: "acc-1" }, { accountId: "acc-1" }, { accountId: "acc-2" }],
      _count: { states: 2, accountLinks: 3 },
    });
    transactionCount.mockResolvedValue(42);

    const impact = await getBankDeletionImpact("ws-1", "bank-1");

    expect(impact).toMatchObject({
      connection: { id: "bank-1", bankName: "Banque Fictive", status: "CONNECTED", hasIdentity: true },
      deleted: { connection: 1, accountLinks: 3, authorizationStates: 2, identity: 1 },
      kept: { linkedAccounts: 2, importedTransactions: 42 },
      willRevokeAtProvider: true,
    });
    expect(transactionCount).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws-1",
        accountId: { in: ["acc-1", "acc-2"] },
        externalRef: { startsWith: "finapi:" },
      },
    });
  });

  it("does not plan provider revocation when already disconnected", async () => {
    bankConnectionFindFirst.mockResolvedValue({
      id: "bank-1",
      bankName: "Banque Fictive",
      status: "DISCONNECTED",
      externalConnectionId: "ext-1",
      lastSyncedAt: null,
      identity: null,
      accountLinks: [],
      _count: { states: 0, accountLinks: 0 },
    });

    const impact = await getBankDeletionImpact("ws-1", "bank-1");

    expect(impact?.willRevokeAtProvider).toBe(false);
    expect(impact?.deleted.identity).toBe(0);
    expect(transactionCount).not.toHaveBeenCalled();
  });

  it("returns null for a foreign connection and deletes workspace-scoped rows", async () => {
    bankConnectionFindFirst.mockResolvedValue(null);
    expect(await getBankDeletionImpact("ws-1", "bank-foreign")).toBeNull();

    bankConnectionDeleteMany.mockResolvedValue({ count: 1 });
    expect(await deleteBankConnectionRecord({ workspaceId: "ws-1", connectionId: "bank-1" })).toBe(true);
    expect(bankConnectionDeleteMany).toHaveBeenCalledWith({
      where: { id: "bank-1", workspaceId: "ws-1" },
    });
  });
});
