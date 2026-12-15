import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const requirePermissionMock = vi.fn();
const hasModuleMock = vi.fn();
const integrationImpactMock = vi.fn();
const aiImpactMock = vi.fn();
const bankImpactMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requirePermission: (...args: unknown[]) => requirePermissionMock(...args),
}));
vi.mock("@/modules/catalog/catalog", () => ({
  hasModule: (...args: unknown[]) => hasModuleMock(...args),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("not-found");
  },
}));
vi.mock("@/modules/integrations/repository", () => ({
  getIntegrationDeletionImpact: (...args: unknown[]) => integrationImpactMock(...args),
}));
vi.mock("@/modules/ai-costs/connections.repository", () => ({
  getAiConnectionDeletionImpact: (...args: unknown[]) => aiImpactMock(...args),
}));
vi.mock("@/modules/bank/repository", () => ({
  getBankDeletionImpact: (...args: unknown[]) => bankImpactMock(...args),
}));
vi.mock("./integrations/actions", () => ({ deleteConnectionAction: vi.fn() }));
vi.mock("./ai-costs/connections/actions", () => ({ deleteAiConnectionAction: vi.fn() }));
vi.mock("./budget/bank-actions", () => ({ deleteBankConnectionAction: vi.fn() }));

const { default: IntegrationDeletePage } = await import("./integrations/[id]/delete/page");
const { default: AiDeletePage } = await import("./ai-costs/connections/[id]/delete/page");
const { default: BankDeletePage } = await import("./budget/bank/[id]/delete/page");

const USER = {
  id: "user-1",
  email: "owner@example.test",
  name: null,
  sessionId: "session-1",
  workspace: {
    id: "ws-1",
    name: "Espace",
    kind: "PERSONAL",
    role: "OWNER",
    permissionOverrides: [],
    modules: ["development", "ai-costs", "budget"],
  },
};

async function render(page: () => Promise<unknown>): Promise<string> {
  return renderToStaticMarkup((await page()) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  requirePermissionMock.mockResolvedValue(USER);
  hasModuleMock.mockReturnValue(true);
});

describe("connector deletion preview pages (M18-05)", () => {
  it("shows what an integration deletion removes and keeps, with confirmation", async () => {
    integrationImpactMock.mockResolvedValue({
      connection: {
        id: "int-1",
        provider: "GITHUB",
        instanceUrl: "",
        externalOwner: "acme",
        hasStoredToken: true,
      },
      deleted: {
        projects: 3,
        issues: 4,
        milestones: 1,
        pullRequests: 2,
        releases: 1,
        deployments: 0,
        ciRuns: 0,
        ciJobs: 0,
        actionsBilling: 0,
        actionsUsage: 0,
        ciUsage: 0,
        ciMinuteRates: 0,
        timeEntries: 5,
        timeEntrySnapshots: 0,
        cacheEntries: 6,
        syncRuns: 7,
      },
      deletedTotal: 29,
      agentRunLinksRemoved: 2,
      kept: { costEntries: 11, agentRuns: 4 },
    });

    const html = await render(() =>
      IntegrationDeletePage({
        params: Promise.resolve({ id: "int-1" }),
        searchParams: Promise.resolve({}),
      }),
    );

    expect(html).toContain("Supprimer la connexion d&#x27;intégration");
    expect(html).toContain("29 ligne(s)");
    expect(html).toContain("Projets suivis");
    expect(html).toContain("11");
    expect(html).toContain("Runs d&#x27;agents");
    expect(html).toContain('name="confirm"');
    expect(html).toContain('value="int-1"');
    expect(html).toContain("révoquez aussi ce jeton");
  });

  it("shows the AI connection credential state, kept lines and confirmation", async () => {
    aiImpactMock.mockResolvedValue({
      connection: {
        id: "ai-1",
        provider: "OPENAI",
        instanceUrl: "",
        accountLabel: "Organisation fictive",
        status: "VALID",
        hasCredential: true,
        revokedAt: null,
      },
      deleted: { connection: 1 },
      kept: { costLines: 12, usageLines: 8 },
    });

    const html = await render(() =>
      AiDeletePage({
        params: Promise.resolve({ id: "ai-1" }),
        searchParams: Promise.resolve({ status: "unconfirmed" }),
      }),
    );

    expect(html).toContain("OPENAI");
    expect(html).toContain("Organisation fictive");
    expect(html).toContain("clé stockée : oui");
    expect(html).toContain("12");
    expect(html).toContain("8");
    expect(html).toContain("Cochez la case de confirmation");
    expect(html).toContain('name="confirm"');
  });

  it("shows bank revocation, links removed and imported transactions kept", async () => {
    bankImpactMock.mockResolvedValue({
      connection: {
        id: "bank-1",
        bankName: "Banque Fictive",
        status: "CONNECTED",
        hasIdentity: true,
        lastSyncedAt: new Date("2026-12-15T08:00:00Z"),
      },
      deleted: { connection: 1, accountLinks: 2, authorizationStates: 1, identity: 1 },
      kept: { linkedAccounts: 2, importedTransactions: 42 },
      willRevokeAtProvider: true,
    });

    const html = await render(() =>
      BankDeletePage({
        params: Promise.resolve({ id: "bank-1" }),
        searchParams: Promise.resolve({ status: "revoke_failed" }),
      }),
    );

    expect(html).toContain("Banque Fictive");
    expect(html).toContain("42");
    expect(html).toContain("révocation est effectuée auprès de finAPI");
    expect(html).toContain("La révocation auprès de finAPI a échoué");
    expect(html).toContain('name="confirm"');
  });

  it("answers not found when the connector does not belong to the workspace", async () => {
    integrationImpactMock.mockResolvedValue(null);

    await expect(
      IntegrationDeletePage({
        params: Promise.resolve({ id: "foreign" }),
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow("not-found");
  });
});
