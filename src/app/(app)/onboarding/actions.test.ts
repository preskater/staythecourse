import { beforeEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS } from "@/modules/catalog/catalog";
import type { WorkspaceRole } from "@/modules/identity/workspace";

let role: WorkspaceRole = "OWNER";

const mocks = vi.hoisted(() => ({
  saveWorkspaceType: vi.fn(),
  acknowledgePrivacy: vi.fn(),
  applyModuleSelection: vi.fn(),
  recordStep: vi.fn(),
  skipRemainingSteps: vi.fn(),
  readWorkspacePlan: vi.fn(),
  redirect: vi.fn(),
  revalidatePath: vi.fn(),
  recordAuditEventSafely: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({
  requireUser: async () => ({ id: "user-1", workspace: { id: "ws-1", role } }),
}));
vi.mock("@/modules/catalog/repository", () => ({
  readWorkspacePlan: mocks.readWorkspacePlan,
}));
vi.mock("@/modules/onboarding/repository", () => ({
  saveWorkspaceType: mocks.saveWorkspaceType,
  acknowledgePrivacy: mocks.acknowledgePrivacy,
  applyModuleSelection: mocks.applyModuleSelection,
  recordStep: mocks.recordStep,
  skipRemainingSteps: mocks.skipRemainingSteps,
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: mocks.recordAuditEventSafely,
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    mocks.redirect(url);
    throw new Error(`redirect:${url}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

const {
  acknowledgePrivacyAction,
  completeStepAction,
  saveModulesAction,
  saveWorkspaceTypeAction,
  skipOnboardingAction,
  skipStepAction,
} = await import("./actions");

const form = (fields: Record<string, string> = {}) => {
  const data = new FormData();
  Object.entries(fields).forEach(([key, value]) => data.set(key, value));
  return data;
};

const modulesForm = (modules: string[]) => {
  const data = new FormData();
  for (const moduleKey of modules) data.append("modules", moduleKey);
  return data;
};

async function redirectedTo(run: () => Promise<unknown>): Promise<string> {
  await expect(run()).rejects.toThrow(/^redirect:/);
  return mocks.redirect.mock.calls.at(-1)![0] as string;
}

beforeEach(() => {
  role = "OWNER";
  vi.clearAllMocks();
  mocks.saveWorkspaceType.mockResolvedValue(undefined);
  mocks.acknowledgePrivacy.mockResolvedValue(undefined);
  mocks.applyModuleSelection.mockResolvedValue([]);
  mocks.recordStep.mockResolvedValue("ok");
  mocks.skipRemainingSteps.mockResolvedValue(undefined);
  mocks.recordAuditEventSafely.mockResolvedValue(undefined);
  mocks.readWorkspacePlan.mockResolvedValue({
    planKey: "default",
    label: "Complet",
    allowedModules: [...MODULE_KEYS],
    seatLimit: null,
    known: true,
  });
});

describe("authorisation", () => {
  it.each(["MEMBER", "VIEWER"] as const)(
    "refuses every onboarding action from a %s without writing",
    async (refusedRole) => {
      role = refusedRole;
      const calls = [
        () => saveWorkspaceTypeAction(form({ kind: "COMPANY" })),
        () => saveModulesAction(modulesForm(["budget"])),
        () => acknowledgePrivacyAction(form({ confirm: "yes" })),
        () => completeStepAction(form({ step: "SOURCES" })),
        () => skipStepAction(form({ step: "SOURCES" })),
        () => skipOnboardingAction(),
      ];

      for (const call of calls) {
        expect(await redirectedTo(call)).toBe("/onboarding?status=forbidden");
      }
      expect(mocks.saveWorkspaceType).not.toHaveBeenCalled();
      expect(mocks.acknowledgePrivacy).not.toHaveBeenCalled();
      expect(mocks.applyModuleSelection).not.toHaveBeenCalled();
      expect(mocks.recordStep).not.toHaveBeenCalled();
      expect(mocks.skipRemainingSteps).not.toHaveBeenCalled();
      expect(mocks.recordAuditEventSafely).not.toHaveBeenCalled();
    },
  );
});

describe("saveWorkspaceTypeAction", () => {
  it("saves the kind, records the step and audits the change", async () => {
    const url = await redirectedTo(() => saveWorkspaceTypeAction(form({ kind: "COMPANY" })));

    expect(url).toBe("/onboarding?status=saved");
    expect(mocks.saveWorkspaceType).toHaveBeenCalledWith("ws-1", "COMPANY");
    expect(mocks.recordAuditEventSafely).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        actorId: "user-1",
        action: "workspace.kind_change",
        entityType: "WORKSPACE",
        entityId: "ws-1",
        metadata: { kind: "COMPANY" },
      }),
    );
  });

  it("refuses an unknown kind without writing", async () => {
    const url = await redirectedTo(() => saveWorkspaceTypeAction(form({ kind: "BUSINESS" })));

    expect(url).toBe("/onboarding?step=WORKSPACE_TYPE&status=invalid");
    expect(mocks.saveWorkspaceType).not.toHaveBeenCalled();
    expect(mocks.recordAuditEventSafely).not.toHaveBeenCalled();
  });

  it("reports a database failure without auditing a change that did not happen", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.saveWorkspaceType.mockRejectedValue(new Error("boom"));

    expect(await redirectedTo(() => saveWorkspaceTypeAction(form({ kind: "FAMILY" })))).toBe(
      "/onboarding?status=error",
    );
    expect(mocks.recordAuditEventSafely).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});

describe("saveModulesAction", () => {
  it("saves the catalog-ordered selection, records the step and audits every change", async () => {
    mocks.applyModuleSelection.mockResolvedValue([
      { key: "profitability", enabled: true },
      { key: "budget", enabled: false },
    ]);

    const url = await redirectedTo(() =>
      saveModulesAction(modulesForm(["profitability", "budget", "real-estate"])),
    );

    expect(url).toBe("/onboarding?status=saved");
    expect(mocks.applyModuleSelection).toHaveBeenCalledWith("ws-1", [
      "budget",
      "real-estate",
      "profitability",
    ]);
    expect(mocks.recordStep).toHaveBeenCalledWith("ws-1", "MODULES", "DONE");
    expect(mocks.recordAuditEventSafely).toHaveBeenCalledWith(
      expect.objectContaining({ action: "module.enable", entityType: "MODULE", entityId: "profitability" }),
    );
    expect(mocks.recordAuditEventSafely).toHaveBeenCalledWith(
      expect.objectContaining({ action: "module.disable", entityType: "MODULE", entityId: "budget" }),
    );
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/", "layout");
  });

  it("refuses a module without its prerequisite without writing", async () => {
    const url = await redirectedTo(() => saveModulesAction(modulesForm(["profitability"])));

    expect(url).toBe("/onboarding?step=MODULES&status=invalid");
    expect(mocks.applyModuleSelection).not.toHaveBeenCalled();
    expect(mocks.recordStep).not.toHaveBeenCalled();
  });

  it("refuses an unknown module without writing", async () => {
    const url = await redirectedTo(() => saveModulesAction(modulesForm(["budget", "billing"])));

    expect(url).toBe("/onboarding?step=MODULES&status=invalid");
    expect(mocks.applyModuleSelection).not.toHaveBeenCalled();
  });

  it("refuses a valid selection containing a module excluded by the plan", async () => {
    mocks.readWorkspacePlan.mockResolvedValue({
      planKey: "restricted",
      label: "Restreint (exemple)",
      allowedModules: ["budget", "real-estate", "development", "micro-business"],
      seatLimit: 2,
      known: true,
    });

    const url = await redirectedTo(() =>
      saveModulesAction(modulesForm(["budget", "ai-costs"])),
    );

    expect(url).toBe("/onboarding?step=MODULES&status=not_entitled");
    expect(mocks.applyModuleSelection).not.toHaveBeenCalled();
    expect(mocks.recordStep).not.toHaveBeenCalled();
  });
});

describe("acknowledgePrivacyAction", () => {
  it("requires the explicit checkbox before recording anything", async () => {
    const url = await redirectedTo(() => acknowledgePrivacyAction(form()));

    expect(url).toBe("/onboarding?step=PRIVACY&status=unconfirmed");
    expect(mocks.acknowledgePrivacy).not.toHaveBeenCalled();
    expect(mocks.recordAuditEventSafely).not.toHaveBeenCalled();
  });

  it("records the acknowledgement and audits it", async () => {
    const url = await redirectedTo(() => acknowledgePrivacyAction(form({ confirm: "yes" })));

    expect(url).toBe("/onboarding?status=saved");
    expect(mocks.acknowledgePrivacy).toHaveBeenCalledWith("ws-1");
    expect(mocks.recordAuditEventSafely).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "onboarding.privacy_acknowledge",
        entityType: "WORKSPACE",
        entityId: "ws-1",
      }),
    );
  });
});

describe("completeStepAction", () => {
  it("accepts only the declarative steps", async () => {
    const url = await redirectedTo(() => completeStepAction(form({ step: "MODULES" })));

    expect(url).toBe("/onboarding?status=invalid");
    expect(mocks.recordStep).not.toHaveBeenCalled();
  });

  it("sends the user back to privacy when the source step has no acknowledgement", async () => {
    mocks.recordStep.mockResolvedValue("privacy_required");

    const url = await redirectedTo(() => completeStepAction(form({ step: "SOURCES" })));

    expect(url).toBe("/onboarding?step=PRIVACY&status=privacy_required");
    expect(mocks.recordStep).toHaveBeenCalledWith("ws-1", "SOURCES", "DONE");
  });

  it("marks the source step done once the acknowledgement exists", async () => {
    const url = await redirectedTo(() => completeStepAction(form({ step: "SOURCES" })));

    expect(url).toBe("/onboarding?status=saved");
    expect(mocks.recordStep).toHaveBeenCalledWith("ws-1", "SOURCES", "DONE");
  });
});

describe("skipping", () => {
  it("marks a skipped step without touching any workspace data", async () => {
    const url = await redirectedTo(() => skipStepAction(form({ step: "SOURCES" })));

    expect(url).toBe("/onboarding?status=skipped");
    expect(mocks.recordStep).toHaveBeenCalledWith("ws-1", "SOURCES", "SKIPPED");
    expect(mocks.saveWorkspaceType).not.toHaveBeenCalled();
    expect(mocks.applyModuleSelection).not.toHaveBeenCalled();
    expect(mocks.acknowledgePrivacy).not.toHaveBeenCalled();
    expect(mocks.recordAuditEventSafely).not.toHaveBeenCalled();
  });

  it("refuses an unknown step", async () => {
    const url = await redirectedTo(() => skipStepAction(form({ step: "NOPE" })));

    expect(url).toBe("/onboarding?status=invalid");
    expect(mocks.recordStep).not.toHaveBeenCalled();
  });

  it("skips the whole assistant without touching workspace data", async () => {
    const url = await redirectedTo(() => skipOnboardingAction());

    expect(url).toBe("/onboarding?status=skipped_all");
    expect(mocks.skipRemainingSteps).toHaveBeenCalledWith("ws-1");
    expect(mocks.saveWorkspaceType).not.toHaveBeenCalled();
    expect(mocks.applyModuleSelection).not.toHaveBeenCalled();
    expect(mocks.acknowledgePrivacy).not.toHaveBeenCalled();
    expect(mocks.recordStep).not.toHaveBeenCalled();
  });
});
