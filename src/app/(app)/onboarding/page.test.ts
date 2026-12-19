import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MODULE_KEYS, type ModuleKey } from "@/modules/catalog/catalog";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getOnboardingState: vi.fn(),
  readSourceCounts: vi.fn(),
  readProjectMappingCounts: vi.fn(),
  readWorkspacePlan: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireUser: mocks.requireUser }));
vi.mock("@/modules/catalog/repository", () => ({
  readWorkspacePlan: mocks.readWorkspacePlan,
}));
vi.mock("@/modules/onboarding/repository", () => ({
  getOnboardingState: mocks.getOnboardingState,
  readSourceCounts: mocks.readSourceCounts,
  readProjectMappingCounts: mocks.readProjectMappingCounts,
}));
vi.mock("./actions", () => ({
  acknowledgePrivacyAction: vi.fn(),
  completeStepAction: vi.fn(),
  saveModulesAction: vi.fn(),
  saveWorkspaceTypeAction: vi.fn(),
  skipOnboardingAction: vi.fn(),
  skipStepAction: vi.fn(),
}));

const { default: OnboardingPage, dynamic } = await import("./page");

const ACKNOWLEDGED = new Date("2026-12-19T10:00:00.000Z");

function session(
  modules: ModuleKey[] = ["budget", "real-estate", "development"],
  role = "OWNER",
) {
  return {
    id: "owner-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: { id: "ws-1", name: "Personnel", kind: "PERSONAL", role, modules },
  };
}

async function render(
  params: Record<string, string> = {},
  user = session(),
): Promise<string> {
  mocks.requireUser.mockResolvedValue(user);
  const element = await OnboardingPage({ searchParams: Promise.resolve(params) });
  return renderToStaticMarkup(element as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOnboardingState.mockResolvedValue({ privacyAcknowledgedAt: null, steps: [] });
  mocks.readSourceCounts.mockResolvedValue({ development: 1, "ai-costs": 0, budget: 0 });
  mocks.readProjectMappingCounts.mockResolvedValue({ projects: 2, mappings: 1 });
  mocks.readWorkspacePlan.mockResolvedValue({
    planKey: "default",
    label: "Complet",
    allowedModules: [...MODULE_KEYS],
    seatLimit: null,
    known: true,
  });
});

describe("onboarding page", () => {
  it("is never served from a static cache", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("locks the source step and reads no connection table before the privacy acknowledgement", async () => {
    const html = await render({ step: "SOURCES" });

    expect(html).toContain("Aucune donnée de fournisseur");
    expect(html).not.toContain('href="/integrations"');
    expect(html).not.toContain('href="/budget/bank"');
    expect(mocks.readSourceCounts).not.toHaveBeenCalled();
  });

  it("reads no source or project table while another step is shown", async () => {
    await render();

    expect(mocks.readSourceCounts).not.toHaveBeenCalled();
    expect(mocks.readProjectMappingCounts).not.toHaveBeenCalled();
  });

  it("lists only active modules' sources with their counts once privacy is acknowledged", async () => {
    mocks.getOnboardingState.mockResolvedValue({
      privacyAcknowledgedAt: ACKNOWLEDGED,
      steps: [
        { step: "WORKSPACE_TYPE", status: "DONE" },
        { step: "MODULES", status: "DONE" },
        { step: "PRIVACY", status: "DONE" },
      ],
    });

    const html = await render({ step: "SOURCES" }, session(["budget", "development"]));

    expect(mocks.readSourceCounts).toHaveBeenCalledWith("ws-1");
    expect(html).toContain('href="/integrations"');
    expect(html).toContain('href="/budget/bank"');
    expect(html).toContain("1 connexion enregistrée");
    expect(html).toContain("Aucune connexion");
    expect(html).not.toContain('href="/ai-costs/connections"');
  });

  it("resumes at the first undecided step after a partial run", async () => {
    mocks.getOnboardingState.mockResolvedValue({
      privacyAcknowledgedAt: null,
      steps: [{ step: "WORKSPACE_TYPE", status: "DONE" }],
    });

    const html = await render();

    expect(html).toContain("Enregistrer les modules");
    expect(mocks.readSourceCounts).not.toHaveBeenCalled();
  });

  it("shows the completion summary once every step is decided, including skipped ones", async () => {
    mocks.getOnboardingState.mockResolvedValue({
      privacyAcknowledgedAt: null,
      steps: [
        { step: "WORKSPACE_TYPE", status: "SKIPPED" },
        { step: "MODULES", status: "SKIPPED" },
        { step: "PRIVACY", status: "SKIPPED" },
        { step: "SOURCES", status: "SKIPPED" },
        { step: "PROJECT_MAPPING", status: "SKIPPED" },
      ],
    });

    const html = await render();

    expect(html).toContain("Assistant terminé");
    expect(html).not.toContain("Passer l&#x27;assistant");
  });

  it("shows project and mapping counts with links when the required modules are active", async () => {
    const html = await render(
      { step: "PROJECT_MAPPING" },
      session(["micro-business", "development"]),
    );

    expect(mocks.readProjectMappingCounts).toHaveBeenCalledWith("ws-1");
    expect(mocks.readSourceCounts).not.toHaveBeenCalled();
    expect(html).toContain("Projets actifs");
    expect(html).toContain('href="/micro-business/mapping"');
  });

  it("explains which modules are missing for project mapping", async () => {
    const html = await render({ step: "PROJECT_MAPPING" }, session(["development"]));

    expect(html).toContain("Cette étape demande les modules");
    expect(html).toContain("Micro-entreprise");
  });

  it("shows plan-excluded modules read-only in the module step", async () => {
    mocks.getOnboardingState.mockResolvedValue({
      privacyAcknowledgedAt: null,
      steps: [{ step: "WORKSPACE_TYPE", status: "DONE" }],
    });
    mocks.readWorkspacePlan.mockResolvedValue({
      planKey: "restricted",
      label: "Restreint (exemple)",
      allowedModules: ["budget", "real-estate", "development", "micro-business"],
      seatLimit: 2,
      known: true,
    });

    const html = await render();

    expect(html).toContain("Non inclus dans");
    expect(html).toContain('value="budget"');
    expect(html).not.toContain('value="ai-costs"');
  });

  it("shows no write controls to a read-only role", async () => {
    mocks.getOnboardingState.mockResolvedValue({
      privacyAcknowledgedAt: ACKNOWLEDGED,
      steps: [{ step: "PRIVACY", status: "DONE" }],
    });

    const html = await render({ step: "PRIVACY" }, session(["budget"], "MEMBER"));

    expect(html).toContain("Seuls le propriétaire et les administrateurs");
    expect(html).not.toContain("Passer l&#x27;assistant");
    expect(html).not.toContain("Enregistrer");
  });

  it("reports a privacy form submitted without the checkbox", async () => {
    const html = await render({ step: "PRIVACY", status: "unconfirmed" });

    expect(html).toContain("Cochez la case pour confirmer");
  });
});
