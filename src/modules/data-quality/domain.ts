import type { ModuleKey } from "@/modules/catalog/catalog";
import {
  hasPermission,
  type PermissionAccess,
} from "@/modules/identity/permissions";

/**
 * Reconciliation and data-quality vocabulary (M18-04). Pure, no I/O.
 *
 * Every detector is deterministic over stored metadata, bounded, and read-only:
 * findings never fix anything and never copy raw payloads (transaction labels,
 * issue titles, imported rows, secrets). Each finding links to its resolution
 * workflow, where existing permissions still apply.
 */

export const DATA_QUALITY_CATEGORIES = [
  "stale_sources",
  "missing_dimensions",
  "duplicate_candidates",
  "invoice_variance",
  "incomplete_periods",
] as const;

export type DataQualityCategory = (typeof DATA_QUALITY_CATEGORIES)[number];

export type FindingSeverity = "warning" | "error";

export type DataQualityFinding = {
  /** Deterministic identifier, safe to use as a DOM key. */
  id: string;
  category: DataQualityCategory;
  severity: FindingSeverity;
  title: string;
  detail: string;
  href: string;
  hrefLabel: string;
};

export type DetectorState = "ok" | "inactive" | "forbidden" | "error";

export type DataQualitySection = {
  category: DataQualityCategory;
  state: DetectorState;
  findings: DataQualityFinding[];
  truncated: boolean;
  note: string | null;
};

export const DATA_QUALITY_CATEGORY_LABELS: Record<DataQualityCategory, string> = {
  stale_sources: "Sources périmées",
  missing_dimensions: "Dimensions manquantes",
  duplicate_candidates: "Doublons candidats",
  invoice_variance: "Écarts de facture",
  incomplete_periods: "Périodes incomplètes",
};

export const DATA_QUALITY_SECTIONS: readonly {
  category: DataQualityCategory;
  label: string;
  rule: string;
  empty: string;
}[] = [
  {
    category: "stale_sources",
    label: DATA_QUALITY_CATEGORY_LABELS.stale_sources,
    rule: "Connexion d'intégration en erreur, jamais synchronisée ou sans succès depuis plus de 24 heures ; connexion bancaire à réautoriser, en erreur ou périmée ; clé de fournisseur IA en erreur.",
    empty: "Aucune source périmée détectée sur les données actuelles.",
  },
  {
    category: "missing_dimensions",
    label: DATA_QUALITY_CATEGORY_LABELS.missing_dimensions,
    rule: "Coûts en brouillon avec un reste non réparti ou sans aucune dimension, et activité de dépôt ouverte non attribuée ou ambiguë dans la file de revue.",
    empty: "Aucune dimension manquante détectée.",
  },
  {
    category: "duplicate_candidates",
    label: DATA_QUALITY_CATEGORY_LABELS.duplicate_candidates,
    rule: "Opérations visibles sur les 12 derniers mois partageant le même compte, la même date, le même libellé normalisé et le même montant. Ce sont des candidats, jamais des doublons confirmés : rien n'est fusionné.",
    empty: "Aucun doublon candidat détecté sur les 12 derniers mois.",
  },
  {
    category: "invoice_variance",
    label: DATA_QUALITY_CATEGORY_LABELS.invoice_variance,
    rule: "Factures fournisseur en écart, sans taux ou sans usage remonté, et périodes avec usage remonté sans facture, sur les 12 derniers mois.",
    empty: "Aucun écart de facture détecté sur les 12 derniers mois.",
  },
  {
    category: "incomplete_periods",
    label: DATA_QUALITY_CATEGORY_LABELS.incomplete_periods,
    rule: "Dernière synchronisation partielle, en échec ou interrompue, derniers imports fournisseur en échec, incomplets ou arrêtés avant la fin, et dernier passage bancaire incomplet ou tronqué.",
    empty: "Aucune période incomplète détectée.",
  },
];

export const MAX_FINDINGS_PER_DETECTOR = 50;
export const STALE_SOURCE_HOURS = 24;
export const DUPLICATE_WINDOW_MONTHS = 12;
export const DUPLICATE_SCAN_LIMIT = 5_000;
export const VARIANCE_WINDOW_MONTHS = 12;
export const AI_IMPORT_AUDIT_LIMIT = 200;

export function capFindings(findings: readonly DataQualityFinding[]): {
  findings: DataQualityFinding[];
  truncated: boolean;
} {
  return {
    findings: findings.slice(0, MAX_FINDINGS_PER_DETECTOR),
    truncated: findings.length > MAX_FINDINGS_PER_DETECTOR,
  };
}

export function sortFindings(findings: readonly DataQualityFinding[]): DataQualityFinding[] {
  return [...findings].sort(
    (left, right) =>
      (left.severity === right.severity ? 0 : left.severity === "error" ? -1 : 1) ||
      left.id.localeCompare(right.id),
  );
}

/**
 * Whether a detector may run for this session: `null` means yes, `"forbidden"` means
 * a domain permission is missing, `"inactive"` means the relevant modules are off.
 * Domain detectors stay behind the M18-01 permissions even though the page itself is
 * open to every read member. Bank sources also follow `isBankOwnerAllowed`: in a
 * personal workspace they are owner-only, so `bankAllowed` is false for other members
 * even when they can read financial data.
 */
export function detectorBlockReason(
  category: DataQualityCategory,
  access: PermissionAccess,
  modules: readonly ModuleKey[],
  bankAllowed: boolean,
): "forbidden" | "inactive" | null {
  const developer = hasPermission(access, "read-developer");
  const financial = hasPermission(access, "read-financial");
  const hasDevelopment = modules.includes("development");
  const hasAiCosts = modules.includes("ai-costs");
  const hasBudget = modules.includes("budget");
  const hasMicroBusiness = modules.includes("micro-business");

  switch (category) {
    case "stale_sources":
    case "incomplete_periods": {
      const developerAllowed = developer && (hasDevelopment || hasAiCosts);
      const bankAllowedForMember = financial && hasBudget && bankAllowed;
      if (developerAllowed || bankAllowedForMember) return null;
      if (!developer && !financial) return "forbidden";
      if (financial && hasBudget && !bankAllowed) return "forbidden";
      return "inactive";
    }
    case "missing_dimensions": {
      const inboxAllowed = developer && hasAiCosts;
      const mappingAllowed = financial && hasMicroBusiness && hasDevelopment;
      if (inboxAllowed || mappingAllowed) return null;
      return !developer && !financial ? "forbidden" : "inactive";
    }
    case "duplicate_candidates":
      if (!financial) return "forbidden";
      return hasBudget ? null : "inactive";
    case "invoice_variance":
      if (!developer) return "forbidden";
      return hasAiCosts ? null : "inactive";
  }
}
