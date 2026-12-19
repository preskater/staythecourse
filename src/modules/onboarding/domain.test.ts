import { describe, expect, it } from "vitest";
import {
  ONBOARDING_STEPS,
  canOpenSourcesStep,
  moduleSelectionChanges,
  onboardingProgress,
  requiresPrivacyAcknowledgement,
  stepStatus,
  visibleSources,
  workspaceKindSchema,
} from "./domain";

describe("onboardingProgress", () => {
  it("starts at the first step when nothing is decided", () => {
    expect(onboardingProgress([])).toEqual({
      total: 5,
      decided: 0,
      complete: false,
      nextStep: "WORKSPACE_TYPE",
    });
  });

  it("resumes at the first undecided step after a partial run", () => {
    const progress = onboardingProgress([
      { step: "WORKSPACE_TYPE" },
      { step: "MODULES" },
    ]);

    expect(progress).toEqual({ total: 5, decided: 2, complete: false, nextStep: "PRIVACY" });
  });

  it("treats skipped steps as decided and completes when every step is decided", () => {
    const progress = onboardingProgress(ONBOARDING_STEPS.map((step) => ({ step })));

    expect(progress).toEqual({ total: 5, decided: 5, complete: true, nextStep: null });
  });
});

describe("step decisions", () => {
  it("reports the recorded status of a step, or null while it is undecided", () => {
    const steps = [{ step: "WORKSPACE_TYPE" as const, status: "SKIPPED" as const }];

    expect(stepStatus(steps, "WORKSPACE_TYPE")).toBe("SKIPPED");
    expect(stepStatus(steps, "MODULES")).toBeNull();
  });

  it("requires the privacy acknowledgement to mark only the source step done", () => {
    expect(requiresPrivacyAcknowledgement("SOURCES", "DONE")).toBe(true);
    expect(requiresPrivacyAcknowledgement("SOURCES", "SKIPPED")).toBe(false);
    expect(requiresPrivacyAcknowledgement("PROJECT_MAPPING", "DONE")).toBe(false);
    expect(requiresPrivacyAcknowledgement("PRIVACY", "DONE")).toBe(false);
  });

  it("blocks the source step until privacy is acknowledged", () => {
    expect(canOpenSourcesStep(null)).toBe(false);
    expect(canOpenSourcesStep(new Date("2026-12-19T10:00:00.000Z"))).toBe(true);
  });
});

describe("workspaceKindSchema", () => {
  it("accepts only the three workspace kinds", () => {
    expect(workspaceKindSchema.safeParse("COMPANY").success).toBe(true);
    expect(workspaceKindSchema.safeParse("BUSINESS").success).toBe(false);
  });
});

describe("moduleSelectionChanges", () => {
  it("disables unselected stored rows before enabling the selection in catalog order", () => {
    const changes = moduleSelectionChanges(
      [
        { moduleKey: "budget", enabled: true },
        { moduleKey: "profitability", enabled: true },
      ],
      ["real-estate", "budget"],
    );

    expect(changes).toEqual([
      { key: "profitability", enabled: false },
      { key: "real-estate", enabled: true },
    ]);
  });

  it("turns off a stored row hidden behind a disabled prerequisite before enabling it", () => {
    const changes = moduleSelectionChanges(
      [
        { moduleKey: "budget", enabled: false },
        { moduleKey: "profitability", enabled: true },
      ],
      ["budget"],
    );

    expect(changes).toEqual([
      { key: "profitability", enabled: false },
      { key: "budget", enabled: true },
    ]);
  });

  it("writes nothing when the stored rows already match the selection", () => {
    expect(
      moduleSelectionChanges(
        [
          { moduleKey: "budget", enabled: true },
          { moduleKey: "real-estate", enabled: false },
        ],
        ["budget"],
      ),
    ).toEqual([]);
  });

  it("ignores unknown stored keys and enables in catalog order", () => {
    expect(
      moduleSelectionChanges(
        [{ moduleKey: "legacy", enabled: true }],
        ["profitability", "real-estate", "budget"],
      ),
    ).toEqual([
      { key: "budget", enabled: true },
      { key: "real-estate", enabled: true },
      { key: "profitability", enabled: true },
    ]);
  });
});

describe("visibleSources", () => {
  const counts = { development: 2, "ai-costs": 0, budget: 1 };

  it("shows only the sources of active modules with their counts", () => {
    const sources = visibleSources(["budget", "development"], counts);

    expect(sources.map((source) => [source.id, source.href, source.count])).toEqual([
      ["development", "/integrations", 2],
      ["budget", "/budget/bank", 1],
    ]);
  });

  it("hides sources of inactive modules and leaves Stripe out", () => {
    expect(visibleSources(["real-estate"], counts)).toEqual([]);
    expect(visibleSources(["micro-business"], counts)).toEqual([]);
  });
});
