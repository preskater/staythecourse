import { AUDIT_RETENTION_DAYS } from "@/modules/audit/domain";
import { CONTENT_RETENTION_DAYS } from "@/modules/privacy/domain";

/**
 * Retention policies (M18-06). Pure, no I/O.
 *
 * Each data class has an explicit default window in days, or `null` for "never purge"
 * (financial records by default). A workspace may override a window through a
 * `RetentionPolicy` row: absent = default, `null` = never, positive integer = custom.
 * Purges are operator-driven and audited; dry runs delete nothing.
 */

export { AUDIT_RETENTION_DAYS };

export const SYNC_RUN_RETENTION_DAYS = 90;
export const DELIVERY_RETENTION_DAYS = 395;
export const AGENT_RUN_RETENTION_DAYS = 365;
export const COST_RETENTION_DAYS = 3650;
export const AGGREGATE_RETENTION_DAYS = 365;
export const MIN_AUDIT_RETENTION_DAYS = 365;
export const MAX_CUSTOM_RETENTION_DAYS = 36_500;

export const RETENTION_POLICY_KEYS = [
  "sync_runs",
  "delivery_history",
  "agent_runs",
  "prompts",
  "costs",
  "financial_records",
  "audit_events",
  "aggregates",
] as const;

export type RetentionPolicyKey = (typeof RETENTION_POLICY_KEYS)[number];

export type RetentionGroup =
  | "raw_telemetry"
  | "prompts"
  | "costs"
  | "financial_records"
  | "audit_events"
  | "aggregates";

export type RetentionPolicyDefinition = {
  readonly key: RetentionPolicyKey;
  readonly group: RetentionGroup;
  readonly groupLabel: string;
  readonly label: string;
  /** `null` means never purge by default. */
  readonly defaultDays: number | null;
  readonly consequence: string;
};

/** The one catalogue of retention classes, in display order. */
export const RETENTION_POLICIES: readonly RetentionPolicyDefinition[] = [
  {
    key: "sync_runs",
    group: "raw_telemetry",
    groupLabel: "Télémétrie brute",
    label: "Historique de synchronisation",
    defaultDays: SYNC_RUN_RETENTION_DAYS,
    consequence:
      "Lignes de synchronisation plus anciennes supprimées, sauf le dernier succès de chaque connexion.",
  },
  {
    key: "delivery_history",
    group: "raw_telemetry",
    groupLabel: "Télémétrie brute",
    label: "Historique de livraison",
    defaultDays: DELIVERY_RETENTION_DAYS,
    consequence:
      "Pull requests, releases, déploiements et temps GitLab plus anciens supprimés, avec leurs lignes liées.",
  },
  {
    key: "agent_runs",
    group: "raw_telemetry",
    groupLabel: "Télémétrie brute",
    label: "Métadonnées des runs d'agents",
    defaultDays: AGENT_RUN_RETENTION_DAYS,
    consequence:
      "Runs plus anciens supprimés avec leurs liens de coût, de livraison, signaux et contenu capturé.",
  },
  {
    key: "prompts",
    group: "prompts",
    groupLabel: "Prompts et complétions",
    label: "Contenu capturé",
    defaultDays: CONTENT_RETENTION_DAYS,
    consequence:
      "Prompts et complétions capturés plus anciens supprimés ; les métadonnées du run restent.",
  },
  {
    key: "costs",
    group: "costs",
    groupLabel: "Coûts",
    label: "Coûts et lignes d'usage IA",
    defaultDays: COST_RETENTION_DAYS,
    consequence:
      "Entrées de coût et lignes de coût/usage IA des périodes terminées supprimées ; répartitions et liens suivent. Les marqueurs de renouvellement d'abonnement restent pour éviter une nouvelle facturation.",
  },
  {
    key: "financial_records",
    group: "financial_records",
    groupLabel: "Écritures financières",
    label: "Transactions et budgets",
    defaultDays: null,
    consequence:
      "Transactions par date d'opération et budgets par mois ; les transactions rattachées à un flux immobilier sont conservées. Jamais purgé par défaut ; nécessite aussi --include-financial.",
  },
  {
    key: "audit_events",
    group: "audit_events",
    groupLabel: "Journal d'audit",
    label: "Événements d'audit",
    defaultDays: AUDIT_RETENTION_DAYS,
    consequence:
      "Événements plus anciens supprimés ; la fenêtre ne peut pas descendre sous 365 jours.",
  },
  {
    key: "aggregates",
    group: "aggregates",
    groupLabel: "Agrégats",
    label: "Agrégats Copilot",
    defaultDays: AGGREGATE_RETENTION_DAYS,
    consequence:
      "Snapshots quotidiens Copilot (sièges, usage) plus anciens supprimés ; les snapshots d'état courant sont remplacés à chaque synchronisation.",
  },
];

const BY_KEY = new Map(RETENTION_POLICIES.map((definition) => [definition.key, definition]));

export function isRetentionPolicyKey(value: unknown): value is RetentionPolicyKey {
  return typeof value === "string" && BY_KEY.has(value as RetentionPolicyKey);
}

export function retentionPolicyDefinition(key: RetentionPolicyKey): RetentionPolicyDefinition {
  const definition = BY_KEY.get(key);
  if (!definition) {
    throw new Error(`Unknown retention policy ${String(key)}`);
  }
  return definition;
}

export function defaultRetentionDays(key: RetentionPolicyKey): number | null {
  return BY_KEY.get(key)?.defaultDays ?? null;
}

/**
 * @returns the validation error for a custom window, or `null` when it is valid.
 * Audit retention cannot be shortened below its one-year minimum.
 */
export function retentionDaysError(key: RetentionPolicyKey, days: unknown): string | null {
  if (typeof days !== "number" || !Number.isSafeInteger(days)) {
    return "Nombre de jours entier attendu.";
  }
  if (days < 1 || days > MAX_CUSTOM_RETENTION_DAYS) {
    return `Entre 1 et ${MAX_CUSTOM_RETENTION_DAYS} jours.`;
  }
  if (key === "audit_events" && days < MIN_AUDIT_RETENTION_DAYS) {
    return `Le journal d'audit est conservé au moins ${MIN_AUDIT_RETENTION_DAYS} jours.`;
  }
  return null;
}

/**
 * Resolves one class's effective window for a workspace.
 * `overrides.has(key)` distinguishes an absent row (default) from an explicit `null`
 * (never purge).
 */
export function effectiveRetentionDays(
  key: RetentionPolicyKey,
  overrides: ReadonlyMap<string, number | null>,
): number | null {
  if (overrides.has(key)) {
    return overrides.get(key) ?? null;
  }
  return defaultRetentionDays(key);
}

export function formatRetentionDays(days: number | null): string {
  if (days === null) return "Jamais";
  return days === 1 ? "1 jour" : `${days} jours`;
}
