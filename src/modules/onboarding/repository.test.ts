import { beforeEach, describe, expect, it, vi } from "vitest";

const applyModuleChangeMock = vi.fn();
const readWorkspacePlanMock = vi.fn();

vi.mock("@/modules/catalog/repository", () => ({
  applyModuleChange: (...args: unknown[]) => applyModuleChangeMock(...args),
  readWorkspacePlan: (...args: unknown[]) => readWorkspacePlanMock(...args),
}));

const findOnboardingMock = vi.fn();
const upsertOnboardingMock = vi.fn();
const upsertStepMock = vi.fn();
const createManyStepsMock = vi.fn();
const updateWorkspaceMock = vi.fn();
const findModulesMock = vi.fn();
const transactionMock = vi.fn();
const integrationCountMock = vi.fn();
const aiCountMock = vi.fn();
const bankCountMock = vi.fn();
const projectCountMock = vi.fn();
const projectMappingCountMock = vi.fn();

const prisma = {
  workspaceOnboarding: { findUnique: findOnboardingMock, upsert: upsertOnboardingMock },
  onboardingStepRecord: { upsert: upsertStepMock, createMany: createManyStepsMock },
  workspace: { update: updateWorkspaceMock },
  workspaceModule: { findMany: findModulesMock },
  integrationConnection: { count: integrationCountMock },
  aiProviderConnection: { count: aiCountMock },
  bankConnection: { count: bankCountMock },
  project: { count: projectCountMock },
  projectMapping: { count: projectMappingCountMock },
  $transaction: transactionMock,
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  acknowledgePrivacy,
  applyModuleSelection,
  getOnboardingState,
  readProjectMappingCounts,
  readSourceCounts,
  recordStep,
  saveWorkspaceType,
  skipRemainingSteps,
} = await import("./repository");

const NOW = new Date("2026-12-19T10:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  transactionMock.mockImplementation(async (operations: Promise<unknown>[]) => Promise.all(operations));
  findOnboardingMock.mockResolvedValue(null);
  upsertOnboardingMock.mockResolvedValue({});
  upsertStepMock.mockResolvedValue({});
  createManyStepsMock.mockResolvedValue({ count: 5 });
  updateWorkspaceMock.mockResolvedValue({});
  findModulesMock.mockResolvedValue([]);
  applyModuleChangeMock.mockResolvedValue({ status: "ok" });
  readWorkspacePlanMock.mockResolvedValue({
    planKey: "default",
    label: "Complet",
    allowedModules: [
      "budget",
      "real-estate",
      "development",
      "ai-costs",
      "agents",
      "micro-business",
      "profitability",
      "automation",
      "family",
    ],
    seatLimit: null,
    known: true,
  });
});

describe("getOnboardingState", () => {
  it("reads nothing as not started, scoped to the workspace", async () => {
    expect(await getOnboardingState("ws-1")).toEqual({
      privacyAcknowledgedAt: null,
      steps: [],
    });
    expect(findOnboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1" } }),
    );
  });

  it("returns the acknowledgement and recorded step decisions", async () => {
    findOnboardingMock.mockResolvedValue({
      privacyAcknowledgedAt: NOW,
      steps: [
        { step: "WORKSPACE_TYPE", status: "DONE" },
        { step: "MODULES", status: "SKIPPED" },
      ],
    });

    expect(await getOnboardingState("ws-1")).toEqual({
      privacyAcknowledgedAt: NOW,
      steps: [
        { step: "WORKSPACE_TYPE", status: "DONE" },
        { step: "MODULES", status: "SKIPPED" },
      ],
    });
  });
});

describe("saveWorkspaceType", () => {
  it("updates the workspace kind and records the step in one transaction", async () => {
    await saveWorkspaceType("ws-1", "COMPANY", NOW);

    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(updateWorkspaceMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { kind: "COMPANY" },
    });
    expect(upsertStepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId_step: { workspaceId: "ws-1", step: "WORKSPACE_TYPE" } },
        create: expect.objectContaining({ status: "DONE", decidedAt: NOW }),
      }),
    );
  });
});

describe("acknowledgePrivacy", () => {
  it("stores the acknowledgement and records the privacy step", async () => {
    await acknowledgePrivacy("ws-1", NOW);

    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(upsertOnboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { workspaceId: "ws-1", privacyAcknowledgedAt: NOW },
      }),
    );
    expect(upsertStepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId_step: { workspaceId: "ws-1", step: "PRIVACY" } },
        create: expect.objectContaining({ status: "DONE", decidedAt: NOW }),
      }),
    );
  });
});

describe("recordStep", () => {
  it("refuses to mark the source step done before privacy is acknowledged, writing nothing", async () => {
    expect(await recordStep("ws-1", "SOURCES", "DONE", NOW)).toBe("privacy_required");
    expect(transactionMock).not.toHaveBeenCalled();
    expect(upsertStepMock).not.toHaveBeenCalled();
  });

  it("refuses when the onboarding row exists without an acknowledgement", async () => {
    findOnboardingMock.mockResolvedValue({ privacyAcknowledgedAt: null });

    expect(await recordStep("ws-1", "SOURCES", "DONE", NOW)).toBe("privacy_required");
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("marks the source step done once privacy is acknowledged", async () => {
    findOnboardingMock.mockResolvedValue({ privacyAcknowledgedAt: NOW });

    expect(await recordStep("ws-1", "SOURCES", "DONE", NOW)).toBe("ok");
    expect(upsertStepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId_step: { workspaceId: "ws-1", step: "SOURCES" } },
        create: expect.objectContaining({ status: "DONE", decidedAt: NOW }),
      }),
    );
  });

  it("skips the source step without requiring privacy and without touching workspace data", async () => {
    expect(await recordStep("ws-1", "SOURCES", "SKIPPED", NOW)).toBe("ok");

    expect(findOnboardingMock).not.toHaveBeenCalled();
    expect(upsertStepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId_step: { workspaceId: "ws-1", step: "SOURCES" } },
        create: expect.objectContaining({ status: "SKIPPED", decidedAt: NOW }),
      }),
    );
    expect(updateWorkspaceMock).not.toHaveBeenCalled();
    expect(upsertOnboardingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: "ws-1" },
        create: { workspaceId: "ws-1" },
        update: {},
      }),
    );
  });
});

describe("skipRemainingSteps", () => {
  it("marks every step skipped with skipDuplicates, leaving decided steps alone", async () => {
    await skipRemainingSteps("ws-1", NOW);

    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(createManyStepsMock).toHaveBeenCalledWith({
      data: [
        { workspaceId: "ws-1", step: "WORKSPACE_TYPE", status: "SKIPPED", decidedAt: NOW },
        { workspaceId: "ws-1", step: "MODULES", status: "SKIPPED", decidedAt: NOW },
        { workspaceId: "ws-1", step: "PRIVACY", status: "SKIPPED", decidedAt: NOW },
        { workspaceId: "ws-1", step: "SOURCES", status: "SKIPPED", decidedAt: NOW },
        { workspaceId: "ws-1", step: "PROJECT_MAPPING", status: "SKIPPED", decidedAt: NOW },
      ],
      skipDuplicates: true,
    });
    expect(updateWorkspaceMock).not.toHaveBeenCalled();
    expect(upsertStepMock).not.toHaveBeenCalled();
  });
});

describe("applyModuleSelection", () => {
  it("applies only the diff of the stored rows, in order, through the catalog rules", async () => {
    findModulesMock.mockResolvedValue([
      { moduleKey: "budget", enabled: true },
      { moduleKey: "profitability", enabled: true },
    ]);

    const changes = await applyModuleSelection("ws-1", ["budget", "real-estate"]);

    expect(changes).toEqual([
      { key: "profitability", enabled: false },
      { key: "real-estate", enabled: true },
    ]);
    expect(applyModuleChangeMock.mock.calls).toEqual([
      ["ws-1", { key: "profitability", enabled: false }],
      ["ws-1", { key: "real-estate", enabled: true }],
    ]);
    expect(upsertStepMock).not.toHaveBeenCalled();
  });

  it("fails loudly if the catalog refuses a change after validation", async () => {
    findModulesMock.mockResolvedValue([]);
    applyModuleChangeMock.mockResolvedValue({ status: "missing_prerequisites", missing: ["budget"] });

    await expect(applyModuleSelection("ws-1", ["profitability"])).rejects.toThrow(
      "module selection refused",
    );
  });

  it("ignores stored plan-excluded rows instead of disabling their technical activation", async () => {
    findModulesMock.mockResolvedValue([
      { moduleKey: "budget", enabled: true },
      { moduleKey: "ai-costs", enabled: true },
    ]);
    readWorkspacePlanMock.mockResolvedValue({
      planKey: "restricted",
      label: "Restreint (exemple)",
      allowedModules: ["budget", "real-estate", "development", "micro-business"],
      seatLimit: 2,
      known: true,
    });

    expect(await applyModuleSelection("ws-1", ["budget"])).toEqual([]);
    expect(applyModuleChangeMock).not.toHaveBeenCalled();
  });
});

describe("status reads", () => {
  it("counts registered connections per source, workspace-scoped and without provider calls", async () => {
    integrationCountMock.mockResolvedValue(2);
    aiCountMock.mockResolvedValue(0);
    bankCountMock.mockResolvedValue(1);

    expect(await readSourceCounts("ws-1")).toEqual({
      development: 2,
      "ai-costs": 0,
      budget: 1,
    });
    expect(integrationCountMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", status: { not: "NOT_CONNECTED" } },
    });
    expect(aiCountMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", revokedAt: null },
    });
    expect(bankCountMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", status: { not: "DISCONNECTED" } },
    });
  });

  it("counts active projects and mapping rules for the workspace only", async () => {
    projectCountMock.mockResolvedValue(3);
    projectMappingCountMock.mockResolvedValue(1);

    expect(await readProjectMappingCounts("ws-1")).toEqual({ projects: 3, mappings: 1 });
    expect(projectCountMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", archivedAt: null },
    });
    expect(projectMappingCountMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1" } });
  });
});
