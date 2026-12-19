import { beforeEach, describe, expect, it, vi } from "vitest";

const findManyMock = vi.fn();
const upsertMock = vi.fn();
const entitlementFindUniqueMock = vi.fn();
const entitlementUpsertMock = vi.fn();
const auditMock = vi.fn();

// Only the catalog tables exist on this fake client: a write to any other table
// (a module's own records) would throw instead of passing silently.
vi.mock("@/lib/db", () => ({
  getPrisma: () => ({
    workspaceModule: { findMany: findManyMock, upsert: upsertMock },
    workspaceEntitlement: {
      findUnique: entitlementFindUniqueMock,
      upsert: entitlementUpsertMock,
    },
  }),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));

const { applyModuleChange, readWorkspaceModuleAvailability, readWorkspacePlan, setWorkspacePlan } =
  await import("./repository");

describe("applyModuleChange", () => {
  beforeEach(() => {
    findManyMock.mockReset().mockResolvedValue([]);
    upsertMock.mockReset().mockResolvedValue({});
    entitlementFindUniqueMock.mockReset().mockResolvedValue(null);
    entitlementUpsertMock.mockReset().mockResolvedValue({});
    auditMock.mockReset();
  });

  it("enables a module by writing its activation row only, scoped to the workspace", async () => {
    expect(await applyModuleChange("ws-1", { key: "budget", enabled: true })).toMatchObject({
      status: "ok",
    });

    expect(findManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId: "ws-1" } }));
    expect(upsertMock).toHaveBeenCalledWith({
      where: { workspaceId_moduleKey: { workspaceId: "ws-1", moduleKey: "budget" } },
      create: { workspaceId: "ws-1", moduleKey: "budget", enabled: true, config: undefined },
      update: { enabled: true, config: undefined },
    });
  });

  it("disables by flipping the flag, keeping the stored configuration", async () => {
    findManyMock.mockResolvedValue([{ moduleKey: "budget", enabled: true }]);

    await applyModuleChange("ws-1", { key: "budget", enabled: false });

    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({ update: { enabled: false, config: undefined } }),
    );
  });

  it("writes nothing for an unknown key or a missing prerequisite", async () => {
    expect((await applyModuleChange("ws-1", { key: "billing", enabled: true })).status).toBe(
      "unknown_module",
    );
    expect((await applyModuleChange("ws-1", { key: "profitability", enabled: true })).status).toBe(
      "missing_prerequisites",
    );
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("refuses enabling a module the workspace plan excludes, without touching activation", async () => {
    entitlementFindUniqueMock.mockResolvedValue({ planKey: "restricted" });

    expect(await applyModuleChange("ws-1", { key: "ai-costs", enabled: true })).toEqual({
      status: "not_entitled",
      key: "ai-costs",
    });
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("allows disabling an activation row even when the plan excludes the module", async () => {
    findManyMock.mockResolvedValue([{ moduleKey: "ai-costs", enabled: true }]);
    entitlementFindUniqueMock.mockResolvedValue({ planKey: "restricted" });

    expect(await applyModuleChange("ws-1", { key: "ai-costs", enabled: false })).toMatchObject({
      status: "ok",
      enabled: false,
    });
    expect(upsertMock).toHaveBeenCalled();
  });

  it("allows enabling a module included in a restricted plan", async () => {
    entitlementFindUniqueMock.mockResolvedValue({ planKey: "restricted" });

    expect(await applyModuleChange("ws-1", { key: "budget", enabled: true })).toMatchObject({
      status: "ok",
    });
  });
});

describe("readWorkspacePlan", () => {
  beforeEach(() => {
    entitlementFindUniqueMock.mockReset();
  });

  it("uses the permissive default plan when no entitlement row exists", async () => {
    entitlementFindUniqueMock.mockResolvedValue(null);

    const plan = await readWorkspacePlan("ws-1");

    expect(plan).toMatchObject({
      planKey: "default",
      label: "Complet",
      seatLimit: null,
      known: true,
    });
    expect(plan.allowedModules).toContain("profitability");
    expect(plan.allowedModules).toContain("micro-business");
  });

  it("returns the restricted placeholder limits", async () => {
    entitlementFindUniqueMock.mockResolvedValue({ planKey: "restricted" });

    const plan = await readWorkspacePlan("ws-1");

    expect(plan).toMatchObject({
      planKey: "restricted",
      label: "Restreint (exemple)",
      seatLimit: 2,
      known: true,
    });
    expect(plan.allowedModules).toEqual(["budget", "real-estate", "development", "micro-business"]);
  });

  it("fails closed for an unknown stored plan key", async () => {
    entitlementFindUniqueMock.mockResolvedValue({ planKey: "legacy-commercial" });

    expect(await readWorkspacePlan("ws-1")).toMatchObject({
      planKey: "legacy-commercial",
      label: "Offre inconnue",
      allowedModules: [],
      seatLimit: 0,
      known: false,
    });
  });
});

describe("readWorkspaceModuleAvailability", () => {
  beforeEach(() => {
    findManyMock.mockReset();
    entitlementFindUniqueMock.mockReset();
  });

  it("returns AVAILABLE for an enabled module under the default plan", async () => {
    findManyMock.mockResolvedValue([{ moduleKey: "development", enabled: true }]);
    entitlementFindUniqueMock.mockResolvedValue(null);

    expect(await readWorkspaceModuleAvailability("ws-1", "development")).toBe("AVAILABLE");
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1" } }),
    );
  });

  it("distinguishes a technically disabled module from a plan-excluded one", async () => {
    findManyMock.mockResolvedValue([
      { moduleKey: "ai-costs", enabled: true },
      { moduleKey: "development", enabled: false },
    ]);
    entitlementFindUniqueMock.mockResolvedValue({ planKey: "restricted" });

    expect(await readWorkspaceModuleAvailability("ws-1", "ai-costs")).toBe("NOT_ENTITLED");
    expect(await readWorkspaceModuleAvailability("ws-1", "development")).toBe("MODULE_DISABLED");
  });
});

describe("setWorkspacePlan", () => {
  beforeEach(() => {
    entitlementUpsertMock.mockReset().mockResolvedValue({});
    auditMock.mockReset().mockResolvedValue(undefined);
  });

  it("assigns a validated plan, audits the plan key and never writes module activation", async () => {
    expect(await setWorkspacePlan({ workspaceId: "ws-1", planKey: "restricted", actorId: "actor-1" })).toEqual({
      status: "ok",
      planKey: "restricted",
    });

    expect(entitlementUpsertMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1" },
      create: { workspaceId: "ws-1", planKey: "restricted" },
      update: { planKey: "restricted" },
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        actorId: "actor-1",
        action: "workspace.plan_change",
        entityType: "WORKSPACE",
        entityId: "ws-1",
        outcome: "SUCCESS",
        metadata: { plan: "restricted" },
      }),
    );
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("refuses an unknown plan key without writing or auditing", async () => {
    expect(await setWorkspacePlan({ workspaceId: "ws-1", planKey: "platinum" })).toEqual({
      status: "unknown_plan",
    });

    expect(entitlementUpsertMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });
});
