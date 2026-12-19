import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiObservation,
  BankConnectionObservation,
  IntegrationObservation,
} from "./connectors";

/**
 * Connector diagnostics orchestration and probes. Probes are injected for the
 * orchestration tests; the default probes run against a fake Prisma client that
 * records every query so workspace scoping and secret-free selects are asserted.
 */

const mocks = vi.hoisted(() => ({
  listConnections: vi.fn(),
  listAiConnections: vi.fn(),
  prisma: {
    syncRun: { findFirst: vi.fn() },
    providerCacheEntry: { groupBy: vi.fn() },
    actionsBillingSnapshot: { findMany: vi.fn() },
    ciUsageSnapshot: { findMany: vi.fn() },
    bankConnection: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ getPrisma: () => mocks.prisma }));
vi.mock("@/modules/integrations/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/integrations/repository")>()),
  listConnections: mocks.listConnections,
}));
vi.mock("@/modules/ai-costs/connections.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/ai-costs/connections.repository")>()),
  listAiConnections: mocks.listAiConnections,
}));

const { connectorProbes, readConnectorDiagnostics } = await import("./connector-run");

const NOW = new Date("2026-12-19T12:00:00.000Z");
const HOUR_MS = 3_600_000;
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS);

const integration: IntegrationObservation = {
  id: "conn-1",
  provider: "GITHUB",
  label: "GitHub",
  detail: "github.com",
  requiredScopes: ["repo:read"],
  permissions: [],
  status: "CONNECTED",
  hasStoredToken: true,
  lastSyncedAt: hoursAgo(30),
  lastSyncError: null,
  latestRun: null,
  cache: { entries: 0, lastCheckedAt: null },
  quota: null,
};

const ai: AiObservation = {
  id: "ai-1",
  label: "OpenAI",
  detail: null,
  requiredScopes: ["api.usage.read"],
  grantedScopes: null,
  status: "VALID",
  lastValidatedAt: hoursAgo(1),
  lastValidationError: null,
  revokedAt: null,
};

const bank: BankConnectionObservation = {
  id: "bank-1",
  bankName: "Banque Fictive",
  status: "CONNECTED",
  authorisationExpiresAt: null,
  lastSyncedAt: hoursAgo(1),
  lastSyncError: null,
  lastAttemptAt: hoursAgo(1),
  syncAttemptDate: null,
  syncAttemptsCount: 0,
};

function probes(overrides: Partial<Parameters<typeof readConnectorDiagnostics>[1] extends infer O ? (O extends { probes?: infer P } ? P : never) : never> = {}) {
  return {
    integrations: vi.fn().mockResolvedValue([integration]),
    aiProviders: vi.fn().mockResolvedValue([ai]),
    bank: vi.fn().mockResolvedValue({ configured: true, connections: [bank] }),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("readConnectorDiagnostics", () => {
  it("reads only the families of active modules", async () => {
    const fake = probes();

    const report = await readConnectorDiagnostics(
      { id: "ws-1", kind: "PERSONAL", role: "OWNER", modules: ["development"] },
      { probes: fake, now: NOW },
    );

    expect(fake.integrations).toHaveBeenCalledWith("ws-1");
    expect(fake.aiProviders).not.toHaveBeenCalled();
    expect(fake.bank).not.toHaveBeenCalled();
    expect(report.families.map((family) => family.family)).toEqual(["INTEGRATION"]);
    expect(report.families[0].connectors[0].state).toBe("STALE");
    expect(report.generatedAt).toBe(NOW.toISOString());
  });

  it("reads all three families for an owner with the matching modules", async () => {
    const fake = probes();

    const report = await readConnectorDiagnostics(
      {
        id: "ws-1",
        kind: "PERSONAL",
        role: "OWNER",
        modules: ["development", "ai-costs", "budget"],
      },
      { probes: fake, now: NOW },
    );

    expect(fake.integrations).toHaveBeenCalledWith("ws-1");
    expect(fake.aiProviders).toHaveBeenCalledWith("ws-1");
    expect(fake.bank).toHaveBeenCalledWith("ws-1");
    expect(report.families.map((family) => family.family)).toEqual([
      "INTEGRATION",
      "AI_PROVIDER",
      "BANK",
    ]);
    expect(report.families[1].connectors[0].state).toBe("OK");
    expect(report.families[2].connectors[0].state).toBe("OK");
  });

  it("skips the bank family for a non-owner in a personal workspace", async () => {
    const fake = probes();

    const report = await readConnectorDiagnostics(
      {
        id: "ws-1",
        kind: "PERSONAL",
        role: "MEMBER",
        modules: ["development", "budget"],
      },
      { probes: fake, now: NOW },
    );

    expect(fake.integrations).toHaveBeenCalledWith("ws-1");
    expect(fake.bank).not.toHaveBeenCalled();
    expect(report.families.map((family) => family.family)).toEqual(["INTEGRATION"]);
  });

  it("shows the bank family to a member of a family workspace", async () => {
    const fake = probes();

    const report = await readConnectorDiagnostics(
      { id: "ws-1", kind: "FAMILY", role: "MEMBER", modules: ["budget"] },
      { probes: fake, now: NOW },
    );

    expect(fake.bank).toHaveBeenCalledWith("ws-1");
    expect(report.families.map((family) => family.family)).toEqual(["BANK"]);
  });

  it("turns a failing probe into a notice without hiding the other families", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = probes({
      integrations: vi.fn().mockRejectedValue(new Error("database down")),
      aiProviders: vi.fn().mockResolvedValue([]),
    });

    const report = await readConnectorDiagnostics(
      {
        id: "ws-1",
        kind: "PERSONAL",
        role: "OWNER",
        modules: ["development", "ai-costs"],
      },
      { probes: fake, now: NOW },
    );

    expect(report.families).toHaveLength(2);
    expect(report.families[0].connectors).toEqual([]);
    expect(report.families[0].notice).toContain("illisible");
    expect(report.families[1].connectors).toEqual([]);
    expect(report.families[1].notice).toBeNull();
    consoleSpy.mockRestore();
  });

  it("explains an unconfigured bank connector with a notice and the NOT_CONFIGURED state", async () => {
    const fake = probes({
      bank: vi.fn().mockResolvedValue({ configured: false, connections: [bank] }),
    });

    const report = await readConnectorDiagnostics(
      { id: "ws-1", kind: "PERSONAL", role: "OWNER", modules: ["budget"] },
      { probes: fake, now: NOW },
    );

    expect(report.families[0].notice).toContain("n'est pas configurée");
    expect(report.families[0].connectors[0].state).toBe("NOT_CONFIGURED");
  });
});

describe("default connector probes", () => {
  const connection = {
    id: "conn-1",
    provider: "GITHUB",
    instanceUrl: "",
    externalOwner: "fictitious-org",
    permissions: [],
    status: "CONNECTED",
    lastSyncedAt: hoursAgo(1),
    lastSyncError: null,
    hasStoredToken: true,
    projectCount: 1,
    issueCount: 0,
    milestoneCount: 0,
  };

  beforeEach(() => {
    mocks.listConnections.mockResolvedValue([connection]);
    mocks.listAiConnections.mockResolvedValue([]);
    mocks.prisma.syncRun.findFirst.mockResolvedValue({
      status: "SUCCESS",
      startedAt: hoursAgo(1),
      finishedAt: hoursAgo(0.9),
      errorSummary: null,
    });
    mocks.prisma.providerCacheEntry.groupBy.mockResolvedValue([
      { connectionId: "conn-1", _count: { _all: 2 }, _max: { checkedAt: hoursAgo(1) } },
    ]);
    mocks.prisma.actionsBillingSnapshot.findMany.mockResolvedValue([
      {
        connectionId: "conn-1",
        state: "OK",
        periodStart: new Date("2026-12-01T00:00:00.000Z"),
        periodEnd: new Date("2027-01-01T00:00:00.000Z"),
        totalMinutesUsed: { toFixed: () => "420.00" },
        includedMinutes: { toFixed: () => "2000.00" },
        paidMinutesUsed: null,
        spendingLimitMinutes: null,
        currency: "USD",
      },
    ]);
    mocks.prisma.ciUsageSnapshot.findMany.mockResolvedValue([]);
    mocks.prisma.bankConnection.findMany.mockResolvedValue([]);
  });

  it("scopes every integration query to the workspace and selects no secret", async () => {
    const observations = await connectorProbes.integrations("ws-1");

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      id: "conn-1",
      label: "GitHub",
      hasStoredToken: true,
      cache: { entries: 2 },
      quota: { kind: "ACTIONS", totalMinutesUsed: "420.00" },
    });
    expect(observations[0].requiredScopes).toContain("repo:read");
    expect(mocks.prisma.syncRun.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { connectionId: "conn-1", connection: { workspaceId: "ws-1" } },
        select: { status: true, startedAt: true, finishedAt: true, errorSummary: true },
      }),
    );
    expect(mocks.prisma.providerCacheEntry.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { connection: { workspaceId: "ws-1" } } }),
    );
    expect(mocks.prisma.actionsBillingSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { connection: { workspaceId: "ws-1" } } }),
    );

    const selected = JSON.stringify([
      mocks.prisma.syncRun.findFirst.mock.calls,
      mocks.prisma.providerCacheEntry.groupBy.mock.calls,
      mocks.prisma.actionsBillingSnapshot.findMany.mock.calls,
      mocks.prisma.ciUsageSnapshot.findMany.mock.calls,
    ]);
    expect(selected).not.toMatch(/credentialsCiphertext|ciphertext|token/i);
  });

  it("returns no integration observation when the workspace has no connection", async () => {
    mocks.listConnections.mockResolvedValue([]);

    expect(await connectorProbes.integrations("ws-1")).toEqual([]);
    expect(mocks.prisma.syncRun.findFirst).not.toHaveBeenCalled();
  });

  it("reads the bank connections workspace-scoped without identity or IBAN columns", async () => {
    mocks.prisma.bankConnection.findMany.mockResolvedValue([
      {
        id: "bank-1",
        bankName: "Banque Fictive",
        status: "CONNECTED",
        authorisationExpiresAt: null,
        lastSyncedAt: hoursAgo(1),
        lastSyncError: null,
        lastAttemptAt: hoursAgo(1),
        syncAttemptDate: null,
        syncAttemptsCount: 3,
      },
    ]);

    const observation = await connectorProbes.bank("ws-1");

    expect(observation.connections).toEqual([
      {
        id: "bank-1",
        bankName: "Banque Fictive",
        status: "CONNECTED",
        authorisationExpiresAt: null,
        lastSyncedAt: hoursAgo(1),
        lastSyncError: null,
        lastAttemptAt: hoursAgo(1),
        syncAttemptDate: null,
        syncAttemptsCount: 3,
      },
    ]);
    expect(mocks.prisma.bankConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1" } }),
    );
    const selected = JSON.stringify(mocks.prisma.bankConnection.findMany.mock.calls);
    expect(selected).not.toMatch(/identity|iban|ciphertext|username|password/i);
  });

  it("maps the stored AI connections to safe observations", async () => {
    mocks.listAiConnections.mockResolvedValue([
      {
        id: "ai-1",
        provider: "ANTHROPIC",
        instanceUrl: "",
        accountLabel: "Organisation fictive",
        grantedScopes: null,
        status: "VALID",
        lastValidatedAt: hoursAgo(1),
        lastValidationError: null,
        credentialUpdatedAt: hoursAgo(1),
        revokedAt: null,
      },
    ]);

    const observations = await connectorProbes.aiProviders("ws-1");

    expect(observations).toEqual([
      {
        id: "ai-1",
        label: "Anthropic",
        detail: "Organisation fictive",
        requiredScopes: ["admin:read"],
        grantedScopes: null,
        status: "VALID",
        lastValidatedAt: hoursAgo(1),
        lastValidationError: null,
        revokedAt: null,
      },
    ]);
    expect(JSON.stringify(observations)).not.toMatch(/ciphertext|secret|token/i);
  });
});
