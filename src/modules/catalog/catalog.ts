import { z } from "zod";

/**
 * Module catalog: the single source of truth for what a workspace can enable.
 *
 * Keys are stable identifiers stored in `WorkspaceModule.moduleKey`: never rename
 * one, add a new key instead. Anything not listed here is refused, whatever the
 * database or the browser says.
 *
 * Modules with a `nav` entry have pages; the other keys reserve their identity for
 * later milestones. The dashboard, the alerts and the account page are not
 * modules: every workspace has them.
 */

export const MODULE_KEYS = [
  "budget",
  "real-estate",
  "development",
  "ai-costs",
  "agents",
  "micro-business",
  "profitability",
  "automation",
  "family",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

export const moduleKeySchema = z.enum(MODULE_KEYS);

/** No module takes settings yet: unknown fields are refused rather than stored blindly. */
const noConfig = z.object({}).strict();

type ModuleDefinition = {
  label: string;
  /** Modules that must be active for this one to be. */
  requires: readonly ModuleKey[];
  /** Entries in the main navigation, for modules that have pages. */
  nav?: readonly { href: string; label: string }[];
  config: z.ZodType<Record<string, unknown>>;
};

export const MODULE_CATALOG: Record<ModuleKey, ModuleDefinition> = {
  budget: { label: "Budget", requires: [], nav: [{ href: "/budget", label: "Budget" }], config: noConfig },
  "real-estate": {
    label: "Immobilier",
    requires: [],
    nav: [{ href: "/real-estate", label: "Immobilier" }],
    config: noConfig,
  },
  development: {
    label: "Développement",
    requires: [],
    nav: [
      { href: "/integrations", label: "Intégrations" },
      { href: "/engineering", label: "Coûts d'ingénierie" },
    ],
    config: noConfig,
  },
  "ai-costs": {
    label: "Coûts IA",
    requires: [],
    // The overview is the panel's first page (M12-01); it links to the inbox (M9-06).
    nav: [{ href: "/ai-costs", label: "Coûts IA" }],
    config: noConfig,
  },
  agents: {
    label: "Agents",
    requires: [],
    nav: [{ href: "/agents", label: "Agents" }],
    config: noConfig,
  },
  "micro-business": {
    label: "Micro-entreprise",
    requires: [],
    nav: [{ href: "/micro-business", label: "Micro-entreprise" }],
    config: noConfig,
  },
  // Crosses rents, charges and the ledger: meaningless without both.
  profitability: { label: "Rentabilité", requires: ["budget", "real-estate"], config: noConfig },
  automation: { label: "Automatisation", requires: [], config: noConfig },
  family: { label: "Famille", requires: [], config: noConfig },
};

/** What every workspace that predates the catalog could already use (migration backfill). */
export const DEFAULT_MODULES: readonly ModuleKey[] = ["budget", "real-estate", "development"];

export function isModuleKey(value: unknown): value is ModuleKey {
  return moduleKeySchema.safeParse(value).success;
}

export type ModuleSelectionValidation =
  | { status: "ok"; modules: ModuleKey[] }
  | { status: "unknown_module"; key: string }
  | { status: "missing_prerequisites"; key: ModuleKey; missing: ModuleKey[] };

export type ModuleSelection = ModuleSelectionValidation | { status: "empty" };

/**
 * Checks a set of module keys against the catalog, whatever its origin (seed variable,
 * onboarding selection, a form).
 *
 * - Keys are trimmed, deduplicated and returned in catalog order, like `activeModules`.
 * - An empty set is allowed here (a workspace may disable every module); callers that
 *   need a non-empty set check it themselves.
 * - An unknown key or a missing prerequisite is refused instead of yielding a module
 *   that would silently stay inactive.
 */
export function validateModuleSelection(rawKeys: readonly string[]): ModuleSelectionValidation {
  const selected = new Set<ModuleKey>();
  for (const raw of rawKeys) {
    const key = raw.trim();
    if (key.length === 0) continue;
    if (!isModuleKey(key)) {
      return { status: "unknown_module", key };
    }
    selected.add(key);
  }

  for (const key of MODULE_KEYS) {
    if (!selected.has(key)) continue;
    const missing = MODULE_CATALOG[key].requires.filter((required) => !selected.has(required));
    if (missing.length > 0) {
      return { status: "missing_prerequisites", key, missing };
    }
  }

  return { status: "ok", modules: MODULE_KEYS.filter((key) => selected.has(key)) };
}

/**
 * Reads the initial module set of a workspace from a comma-separated value, such as the
 * seed's `SEED_WORKSPACE_MODULES`.
 *
 * - Unset keeps `DEFAULT_MODULES`, so an environment written before this option existed
 *   still creates a usable workspace.
 * - Empty is refused: it reads as a half-finished edit, not as a deliberate choice.
 * - Keys are validated by `validateModuleSelection`.
 */
export function selectModules(raw: string | undefined): ModuleSelection {
  if (raw === undefined) {
    return { status: "ok", modules: [...DEFAULT_MODULES] };
  }

  const keys = raw
    .split(",")
    .map((key) => key.trim())
    .filter((key) => key.length > 0);

  if (keys.length === 0) {
    return { status: "empty" };
  }

  return validateModuleSelection(keys);
}

/** Modules with pages: the ones a workspace can enable from the interface. */
export const PAGE_MODULES: readonly ModuleKey[] = MODULE_KEYS.filter(
  (key) => MODULE_CATALOG[key].nav,
);

/**
 * The modules a workspace can actually use, in catalog order: enabled, known, and with
 * every prerequisite active in turn. Disabling `budget` therefore switches
 * `profitability` off too, without touching its stored row.
 */
export function activeModules(
  rows: readonly { moduleKey: string; enabled: boolean }[],
): ModuleKey[] {
  const enabled = new Set(rows.filter((row) => row.enabled).map((row) => row.moduleKey));
  const isActive = (key: ModuleKey): boolean =>
    enabled.has(key) && MODULE_CATALOG[key].requires.every(isActive);

  return MODULE_KEYS.filter(isActive);
}

export function hasModule(workspace: { modules: readonly ModuleKey[] }, key: ModuleKey): boolean {
  return workspace.modules.includes(key);
}

/** Main navigation entries for the active modules, in catalog order. */
export function moduleNavLinks(modules: readonly ModuleKey[]): { href: string; label: string }[] {
  return modules.flatMap((key) => MODULE_CATALOG[key].nav ?? []);
}

export type ModuleChange =
  | { status: "ok"; key: ModuleKey; enabled: boolean; config?: Record<string, unknown> }
  | { status: "unknown_module" }
  | { status: "invalid_config"; issues: z.ZodError["issues"] }
  | { status: "missing_prerequisites"; missing: ModuleKey[] }
  | { status: "not_entitled"; key: ModuleKey };

/**
 * Validates a request to enable or disable a module, sent from anywhere (form, script).
 *
 * - The key must be in the catalog.
 * - Enabling needs every prerequisite already active; disabling is always allowed and
 *   only deactivates the dependants.
 * - A configuration, when given, is checked against the module's own schema.
 */
export function validateModuleChange(
  input: { key: unknown; enabled: boolean; config?: unknown },
  active: readonly ModuleKey[],
): ModuleChange {
  const key = moduleKeySchema.safeParse(input.key);
  if (!key.success) {
    return { status: "unknown_module" };
  }

  const definition = MODULE_CATALOG[key.data];

  let config: Record<string, unknown> | undefined;
  if (input.config !== undefined) {
    const parsed = definition.config.safeParse(input.config);
    if (!parsed.success) {
      return { status: "invalid_config", issues: parsed.error.issues };
    }
    config = parsed.data;
  }

  if (input.enabled) {
    const missing = definition.requires.filter((required) => !active.includes(required));
    if (missing.length > 0) {
      return { status: "missing_prerequisites", missing };
    }
  }

  return { status: "ok", key: key.data, enabled: input.enabled, config };
}
