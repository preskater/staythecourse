import { z } from "zod";
import { MODULE_KEYS, isModuleKey, type ModuleKey } from "@/modules/catalog/catalog";
import type { WorkspaceKind } from "@/modules/identity/workspace";

/**
 * Guided modular onboarding (M19-01): pure rules only.
 *
 * A step is "to do" until it has a record (done or skipped): progress and resumption are
 * derived from those records, never stored twice. The wizard is a guide, not a lock on
 * the rest of the application.
 */

export const ONBOARDING_STEPS = [
  "WORKSPACE_TYPE",
  "MODULES",
  "PRIVACY",
  "SOURCES",
  "PROJECT_MAPPING",
] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const ONBOARDING_STEP_STATUSES = ["DONE", "SKIPPED"] as const;

export type OnboardingStepStatus = (typeof ONBOARDING_STEP_STATUSES)[number];

export const onboardingStepSchema = z.enum(ONBOARDING_STEPS);

/** Steps whose "done" is a plain declaration by the user: the others save real state. */
export const completableStepSchema = z.enum(["SOURCES", "PROJECT_MAPPING"]);

export const WORKSPACE_KINDS = ["PERSONAL", "FAMILY", "COMPANY"] as const;

export const workspaceKindSchema = z.enum(WORKSPACE_KINDS);

export const WORKSPACE_KIND_LABELS: Record<WorkspaceKind, string> = {
  PERSONAL: "Personnel",
  FAMILY: "Famille",
  COMPANY: "Entreprise",
};

export const STEP_LABELS: Record<OnboardingStep, string> = {
  WORKSPACE_TYPE: "Type d'espace",
  MODULES: "Modules",
  PRIVACY: "Confidentialité",
  SOURCES: "Sources",
  PROJECT_MAPPING: "Projet",
};

export type OnboardingState = {
  privacyAcknowledgedAt: Date | null;
  steps: readonly { step: OnboardingStep; status: OnboardingStepStatus }[];
};

export type OnboardingProgress = {
  total: number;
  decided: number;
  complete: boolean;
  nextStep: OnboardingStep | null;
};

/** First undecided step, in order: resuming always lands there. */
export function onboardingProgress(
  steps: readonly { step: OnboardingStep }[],
): OnboardingProgress {
  const decidedSteps = new Set(steps.map((entry) => entry.step));
  const decided = ONBOARDING_STEPS.filter((step) => decidedSteps.has(step)).length;

  return {
    total: ONBOARDING_STEPS.length,
    decided,
    complete: decided === ONBOARDING_STEPS.length,
    nextStep: ONBOARDING_STEPS.find((step) => !decidedSteps.has(step)) ?? null,
  };
}

export function stepStatus(
  steps: readonly { step: OnboardingStep; status: OnboardingStepStatus }[],
  step: OnboardingStep,
): OnboardingStepStatus | null {
  return steps.find((entry) => entry.step === step)?.status ?? null;
}

/** The source step displays provider configuration: it opens only after the privacy step. */
export function canOpenSourcesStep(privacyAcknowledgedAt: Date | null): boolean {
  return privacyAcknowledgedAt !== null;
}

/** Marking the source step done needs the privacy acknowledgement; skipping never does. */
export function requiresPrivacyAcknowledgement(
  step: OnboardingStep,
  status: OnboardingStepStatus,
): boolean {
  return step === "SOURCES" && status === "DONE";
}

export type ModuleActivationChange = { key: ModuleKey; enabled: boolean };

/**
 * Minimal changes that make stored activation rows match a selection.
 *
 * Disables run first, then enables in catalog order so prerequisites are active before
 * their dependants. Disabling compares against stored rows, not the session's active
 * list: a module hidden behind a disabled prerequisite is still stored as enabled and
 * must be turned off explicitly when it is not selected.
 */
export function moduleSelectionChanges(
  stored: readonly { moduleKey: string; enabled: boolean }[],
  requested: readonly ModuleKey[],
): ModuleActivationChange[] {
  const storedEnabled = new Set(
    stored
      .filter((row) => row.enabled && isModuleKey(row.moduleKey))
      .map((row) => row.moduleKey as ModuleKey),
  );
  const selected = new Set(requested);
  const changes: ModuleActivationChange[] = [];

  for (const key of MODULE_KEYS) {
    if (storedEnabled.has(key) && !selected.has(key)) {
      changes.push({ key, enabled: false });
    }
  }
  for (const key of MODULE_KEYS) {
    if (selected.has(key) && !storedEnabled.has(key)) {
      changes.push({ key, enabled: true });
    }
  }

  return changes;
}

export type SourceId = "development" | "ai-costs" | "budget";

type SourceDefinition = {
  id: SourceId;
  moduleKey: ModuleKey;
  label: string;
  href: string;
  description: string;
};

/**
 * The existing connection pages the source step links to. Stripe (M16-02) has no page
 * yet and is deliberately absent. Onboarding never calls a provider itself.
 */
export const ONBOARDING_SOURCES: readonly SourceDefinition[] = [
  {
    id: "development",
    moduleKey: "development",
    label: "GitHub et GitLab",
    href: "/integrations",
    description: "Dépôts et activité, en lecture seule. Jetons chiffrés côté serveur.",
  },
  {
    id: "ai-costs",
    moduleKey: "ai-costs",
    label: "Fournisseurs IA",
    href: "/ai-costs/connections",
    description: "Clés chiffrées pour importer l'usage et les coûts.",
  },
  {
    id: "budget",
    moduleKey: "budget",
    label: "Banque (finAPI)",
    href: "/budget/bank",
    description:
      "Comptes en lecture seule par le formulaire hébergé finAPI ; aucun identifiant bancaire n'est stocké.",
  },
];

export type SourceConnectionCounts = Record<SourceId, number>;

export type VisibleSource = SourceDefinition & { count: number };

/** Sources whose module is active in the workspace, with their registered connection count. */
export function visibleSources(
  modules: readonly ModuleKey[],
  counts: Readonly<SourceConnectionCounts>,
): VisibleSource[] {
  return ONBOARDING_SOURCES.filter((source) => modules.includes(source.moduleKey)).map(
    (source) => ({ ...source, count: counts[source.id] }),
  );
}

export type ProjectMappingCounts = { projects: number; mappings: number };
