import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { formatMonthLabel, parseMonthKey, toDateOnlyString } from "@/lib/dates";
import type { InvoiceStatus } from "@/modules/ai-costs/invoice";
import { normaliseLabelForDuplicate } from "@/modules/budget/import";
import { describeInstance } from "@/modules/integrations/domain";
import {
  STALE_SOURCE_HOURS,
  type DataQualityFinding,
} from "./domain";

/**
 * Pure data-quality detectors (M18-04). No I/O, no clock other than the `now`
 * passed in, no mutation. Each rule is deterministic and documented in
 * `DATA_QUALITY_SECTIONS` and `docs/architecture/overview.md`.
 */

const HOUR_MS = 3_600_000;
const RUN_ABANDONED_AFTER_MS = 60 * 60 * 1000;

function isOlderThanHours(value: Date, now: Date, hours: number = STALE_SOURCE_HOURS): boolean {
  return now.getTime() - value.getTime() > hours * HOUR_MS;
}

function shortDate(value: Date): string {
  return toDateOnlyString(value);
}

/* -------------------------------------------------------------------------- */
/* Stale sources                                                              */
/* -------------------------------------------------------------------------- */

export type IntegrationSourceDto = {
  id: string;
  provider: "GITHUB" | "GITLAB";
  instanceUrl: string;
  status: "NOT_CONNECTED" | "CONNECTED" | "ERROR";
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
};

export type BankSourceDto = {
  id: string;
  bankName: string;
  status: string;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
};

export type AiSourceDto = {
  id: string;
  provider: string;
  accountLabel: string | null;
  status: string;
  lastValidationError: string | null;
};

export type StaleSourcesInput = {
  integrations: readonly IntegrationSourceDto[];
  bankConnections: readonly BankSourceDto[];
  aiConnections: readonly AiSourceDto[];
};

export function detectStaleSources(input: StaleSourcesInput, now: Date): DataQualityFinding[] {
  const findings: DataQualityFinding[] = [];

  for (const connection of input.integrations) {
    const context = `${connection.provider} (${describeInstance(connection.provider, connection.instanceUrl)})`;
    if (connection.status === "ERROR") {
      findings.push({
        id: `stale:integration:${connection.id}`,
        category: "stale_sources",
        severity: "error",
        title: "Connexion d'intégration en erreur",
        detail: `${context} · code ${connection.lastSyncError ?? "inconnu"}`,
        href: "/integrations",
        hrefLabel: "Ouvrir les intégrations",
      });
    } else if (connection.lastSyncedAt === null) {
      findings.push({
        id: `stale:integration:${connection.id}`,
        category: "stale_sources",
        severity: "warning",
        title: "Source de dépôt jamais synchronisée",
        detail: `${context} · aucune synchronisation réussie.`,
        href: "/integrations",
        hrefLabel: "Ouvrir les intégrations",
      });
    } else if (isOlderThanHours(connection.lastSyncedAt, now)) {
      findings.push({
        id: `stale:integration:${connection.id}`,
        category: "stale_sources",
        severity: "warning",
        title: "Source de dépôt périmée",
        detail: `${context} · dernière synchronisation le ${shortDate(connection.lastSyncedAt)} (plus de ${STALE_SOURCE_HOURS} h).`,
        href: "/integrations",
        hrefLabel: "Ouvrir les intégrations",
      });
    }
  }

  for (const connection of input.bankConnections) {
    if (connection.status === "PENDING" || connection.status === "DISCONNECTED") continue;

    if (connection.status === "REAUTH_REQUIRED") {
      findings.push({
        id: `stale:bank:${connection.id}`,
        category: "stale_sources",
        severity: "error",
        title: "Réautorisation bancaire requise",
        detail: `${connection.bankName} · consentement expiré ou révoqué.`,
        href: "/budget/bank",
        hrefLabel: "Ouvrir les comptes bancaires",
      });
    } else if (connection.status === "ERROR") {
      findings.push({
        id: `stale:bank:${connection.id}`,
        category: "stale_sources",
        severity: "error",
        title: "Connexion bancaire en erreur",
        detail: `${connection.bankName} · code ${connection.lastSyncError ?? "inconnu"}`,
        href: "/budget/bank",
        hrefLabel: "Ouvrir les comptes bancaires",
      });
    } else if (connection.lastSyncedAt === null) {
      findings.push({
        id: `stale:bank:${connection.id}`,
        category: "stale_sources",
        severity: "warning",
        title: "Source bancaire jamais synchronisée",
        detail: `${connection.bankName} · aucune synchronisation réussie.`,
        href: "/budget/bank",
        hrefLabel: "Ouvrir les comptes bancaires",
      });
    } else if (isOlderThanHours(connection.lastSyncedAt, now)) {
      findings.push({
        id: `stale:bank:${connection.id}`,
        category: "stale_sources",
        severity: "warning",
        title: "Source bancaire périmée",
        detail: `${connection.bankName} · dernière synchronisation le ${shortDate(connection.lastSyncedAt)} (plus de ${STALE_SOURCE_HOURS} h).`,
        href: "/budget/bank",
        hrefLabel: "Ouvrir les comptes bancaires",
      });
    }
  }

  for (const connection of input.aiConnections) {
    if (connection.status !== "INVALID") continue;
    findings.push({
      id: `stale:ai:${connection.id}`,
      category: "stale_sources",
      severity: "error",
      title: "Clé fournisseur IA invalide",
      detail: `${connection.provider}${connection.accountLabel ? ` · ${connection.accountLabel}` : ""} · code ${connection.lastValidationError ?? "inconnu"}`,
      href: "/ai-costs/connections",
      hrefLabel: "Ouvrir les clés fournisseurs",
    });
  }

  return findings;
}

/* -------------------------------------------------------------------------- */
/* Missing dimensions                                                         */
/* -------------------------------------------------------------------------- */

export type InboxDimensionDto = {
  id: string;
  periodStart: string;
  periodEnd: string;
  amount: string;
  currency: string;
  state: "UNALLOCATED" | "PARTIAL" | "ALLOCATED";
  hasDimension: boolean;
};

export type MappingQueueDimensionDto = {
  kind: "ISSUE" | "PULL_REQUEST";
  repository: string;
  number: number;
  status: "unmapped" | "ambiguous";
  selectorLabel: string | null;
  candidateProjectNames: readonly string[];
};

export function detectMissingDimensions(input: {
  inboxEntries: readonly InboxDimensionDto[];
  mappingItems: readonly MappingQueueDimensionDto[];
}): DataQualityFinding[] {
  const findings: DataQualityFinding[] = [];

  for (const entry of input.inboxEntries) {
    if (entry.state === "ALLOCATED" && entry.hasDimension) continue;
    const title =
      entry.state === "UNALLOCATED"
        ? "Coût non réparti"
        : entry.state === "PARTIAL"
          ? "Coût partiellement réparti"
          : "Coût sans dimension";
    const period =
      entry.periodStart === entry.periodEnd
        ? entry.periodStart
        : `${entry.periodStart} → ${entry.periodEnd}`;
    findings.push({
      id: `missing:entry:${entry.id}`,
      category: "missing_dimensions",
      severity: "warning",
      title,
      detail: `${period} · ${entry.amount} ${entry.currency}${entry.hasDimension ? "" : " · aucune dimension sur l'entrée"}`,
      href: "/ai-costs/inbox",
      hrefLabel: "Ouvrir la boîte de réception",
    });
  }

  for (const item of input.mappingItems) {
    const label = item.kind === "PULL_REQUEST" ? "pull request" : "issue";
    const ambiguous = item.status === "ambiguous";
    const candidates =
      ambiguous && item.candidateProjectNames.length > 0
        ? ` · candidats : ${item.candidateProjectNames.join(", ")}`
        : "";
    findings.push({
      id: `missing:mapping:${item.repository}:${item.kind}:${item.number}`,
      category: "missing_dimensions",
      severity: "warning",
      title: ambiguous ? "Attribution ambiguë" : "Activité non attribuée",
      detail: `${item.repository} #${item.number} (${label}) · ${ambiguous ? `ambigu au niveau ${item.selectorLabel ?? "règle"}` : "aucune règle de projet"}${candidates}`,
      href: "/micro-business/mapping",
      hrefLabel: "Ouvrir la revue de mapping",
    });
  }

  return findings;
}

/* -------------------------------------------------------------------------- */
/* Duplicate candidates                                                       */
/* -------------------------------------------------------------------------- */

export type TransactionDuplicateDto = {
  id: string;
  accountId: string;
  accountName: string;
  operationDate: Date;
  label: string;
  amount: string;
  currency: string;
};

export function detectDuplicateCandidates(
  transactions: readonly TransactionDuplicateDto[],
): DataQualityFinding[] {
  const groups = new Map<
    string,
    {
      accountId: string;
      accountName: string;
      operationDate: Date;
      amount: string;
      currency: string;
      count: number;
    }
  >();

  for (const row of transactions) {
    const amount = new Decimal(row.amount).toFixed(2);
    const key = [
      row.accountId,
      shortDate(row.operationDate),
      normaliseLabelForDuplicate(row.label),
      amount,
    ].join("\u0000");
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      groups.set(key, {
        accountId: row.accountId,
        accountName: row.accountName,
        operationDate: row.operationDate,
        amount,
        currency: row.currency,
        count: 1,
      });
    }
  }

  const findings: DataQualityFinding[] = [];
  for (const [key, group] of groups) {
    if (group.count < 2) continue;
    const day = shortDate(group.operationDate);
    const month = day.slice(0, 7);
    const id = createHash("sha256").update(key).digest("hex").slice(0, 16);
    findings.push({
      id: `duplicate:${id}`,
      category: "duplicate_candidates",
      severity: "warning",
      title: "Doublons candidats",
      detail: `${group.accountName} · ${day} · ${group.count} opérations au même montant (${group.amount} ${group.currency}).`,
      href: `/budget?tab=operations&month=${month}&account=${encodeURIComponent(group.accountId)}`,
      hrefLabel: "Ouvrir les opérations du mois",
    });
  }

  return findings.sort(
    (left, right) =>
      left.id.localeCompare(right.id) || left.detail.localeCompare(right.detail),
  );
}

/* -------------------------------------------------------------------------- */
/* Invoice variance                                                           */
/* -------------------------------------------------------------------------- */

export type InvoicePeriodDto = {
  provider: string;
  state: "INVOICED" | "MISSING_INVOICE" | "MISSING_USAGE";
  reportedAmounts: readonly { currency: string; amount: string }[];
  estimatedAmounts: readonly { currency: string; amount: string }[];
  invoiceCount: number;
};

export type InvoiceVarianceDto = {
  id: string;
  provider: string;
  number: string;
  status: InvoiceStatus;
  usageVariance: string | null;
  currency: string;
};

export type InvoiceMonthDto = {
  monthKey: string;
  providers: readonly InvoicePeriodDto[];
  invoices: readonly InvoiceVarianceDto[];
};

function formatAmounts(rows: readonly { currency: string; amount: string }[]): string {
  return rows.map((row) => `${row.amount} ${row.currency}`).join(", ");
}

export function detectInvoiceVariance(months: readonly InvoiceMonthDto[]): DataQualityFinding[] {
  const findings: DataQualityFinding[] = [];

  for (const month of months) {
    const { year, month: monthNumber } = parseMonthKey(month.monthKey);
    const label = formatMonthLabel(year, monthNumber);
    const href = `/ai-costs/reconciliation?month=${month.monthKey}`;

    for (const invoice of month.invoices) {
      if (invoice.status === "RECONCILED") continue;
      const title =
        invoice.status === "VARIANCE"
          ? "Écart de facture"
          : invoice.status === "MISSING_USAGE"
            ? "Usage manquant sur facture"
            : "Taux manquant sur facture";
      const variance =
        invoice.usageVariance !== null
          ? ` · écart d'usage ${invoice.usageVariance} ${invoice.currency}`
          : "";
      findings.push({
        id: `variance:invoice:${month.monthKey}:${invoice.id}`,
        category: "invoice_variance",
        severity: invoice.status === "VARIANCE" ? "error" : "warning",
        title,
        detail: `${label} · ${invoice.provider} · facture ${invoice.number}${variance}`,
        href,
        hrefLabel: "Ouvrir le rapprochement",
      });
    }

    for (const provider of month.providers) {
      const missingInvoice = provider.state === "MISSING_INVOICE";
      const missingUsageWithoutInvoice =
        provider.state === "MISSING_USAGE" && provider.invoiceCount === 0;
      if (!missingInvoice && !missingUsageWithoutInvoice) continue;

      const reported = provider.reportedAmounts.length
        ? ` · usage remonté ${formatAmounts(provider.reportedAmounts)}`
        : "";
      const estimated = provider.estimatedAmounts.length
        ? ` · estimé ${formatAmounts(provider.estimatedAmounts)}`
        : "";
      findings.push({
        id: `variance:period:${month.monthKey}:${provider.provider}`,
        category: "invoice_variance",
        severity: "warning",
        title: missingInvoice ? "Facture manquante" : "Usage manquant",
        detail: `${label} · ${provider.provider}${reported}${estimated}`,
        href,
        hrefLabel: "Ouvrir le rapprochement",
      });
    }
  }

  return findings;
}

/* -------------------------------------------------------------------------- */
/* Incomplete periods                                                         */
/* -------------------------------------------------------------------------- */

export type SyncRunPeriodDto = {
  id: string;
  connectionId: string;
  provider: "GITHUB" | "GITLAB";
  instanceUrl: string;
  status: "RUNNING" | "SUCCESS" | "PARTIAL" | "FAILED";
  startedAt: Date;
  failed: number;
  errorSummary: string | null;
};

export type BankPeriodDto = {
  id: string;
  bankName: string;
  status: string;
  lastSyncError: string | null;
  lastRunFailed: number;
  duplicateScanTruncated: boolean;
};

export type AiImportPeriodDto = {
  id: string;
  provider: string;
  kind: "ai_costs" | "ai_usage";
  failed: boolean;
  error: string | null;
  reconciliation: string | null;
  stoppedBy: string | null;
  usageStoppedBy: string | null;
  seats: string | null;
};

export function detectIncompletePeriods(
  input: {
    syncRuns: readonly SyncRunPeriodDto[];
    bankConnections: readonly BankPeriodDto[];
    aiImports: readonly AiImportPeriodDto[];
  },
  now: Date,
): DataQualityFinding[] {
  const findings: DataQualityFinding[] = [];

  for (const run of input.syncRuns) {
    const context = `${run.provider} (${describeInstance(run.provider, run.instanceUrl)})`;
    if (run.status === "PARTIAL") {
      findings.push({
        id: `incomplete:sync:${run.id}`,
        category: "incomplete_periods",
        severity: "warning",
        title: "Synchronisation partielle",
        detail: `${context} · ${run.failed} dépôt(s) non lus le ${shortDate(run.startedAt)}.`,
        href: "/integrations",
        hrefLabel: "Ouvrir les intégrations",
      });
    } else if (run.status === "FAILED") {
      findings.push({
        id: `incomplete:sync:${run.id}`,
        category: "incomplete_periods",
        severity: "error",
        title: "Synchronisation en échec",
        detail: `${context} · le ${shortDate(run.startedAt)}${run.errorSummary ? ` · code ${run.errorSummary}` : ""}.`,
        href: "/integrations",
        hrefLabel: "Ouvrir les intégrations",
      });
    } else if (
      run.status === "RUNNING" &&
      now.getTime() - run.startedAt.getTime() > RUN_ABANDONED_AFTER_MS
    ) {
      findings.push({
        id: `incomplete:sync:${run.id}`,
        category: "incomplete_periods",
        severity: "error",
        title: "Synchronisation interrompue",
        detail: `${context} · démarrée le ${shortDate(run.startedAt)} et jamais terminée.`,
        href: "/integrations",
        hrefLabel: "Ouvrir les intégrations",
      });
    }
  }

  for (const connection of input.bankConnections) {
    if (connection.status !== "CONNECTED") continue;
    const problems: string[] = [];
    let error = false;
    if (connection.lastSyncError) {
      problems.push(`code ${connection.lastSyncError}`);
      error = true;
    }
    if (connection.lastRunFailed > 0) {
      problems.push(`${connection.lastRunFailed} ligne(s) en échec`);
    }
    if (connection.duplicateScanTruncated) {
      problems.push("vérification des doublons tronquée");
    }
    if (problems.length === 0) continue;
    findings.push({
      id: `incomplete:bank:${connection.id}`,
      category: "incomplete_periods",
      severity: error ? "error" : "warning",
      title: "Synchronisation bancaire incomplète",
      detail: `${connection.bankName} · ${problems.join(" · ")}.`,
      href: "/budget/bank",
      hrefLabel: "Ouvrir les comptes bancaires",
    });
  }

  for (const entry of input.aiImports) {
    const stopped = (value: string | null) => value !== null && value !== "none";
    if (entry.failed) {
      findings.push({
        id: `incomplete:ai:${entry.id}`,
        category: "incomplete_periods",
        severity: "error",
        title:
          entry.kind === "ai_costs"
            ? "Import de coûts fournisseur en échec"
            : "Import d'usage IA en échec",
        detail: `${entry.provider} · import en échec${entry.error ? ` · code ${entry.error}` : ""}.`,
        href: "/ai-costs/import",
        hrefLabel: "Ouvrir l'import des coûts",
      });
      continue;
    }
    if (entry.kind === "ai_costs") {
      const mismatch = entry.reconciliation === "MISMATCH";
      const incomplete = entry.reconciliation === "INCOMPLETE";
      const stoppedEarly = stopped(entry.stoppedBy) || stopped(entry.usageStoppedBy);
      if (!mismatch && !incomplete && !stoppedEarly) continue;
      findings.push({
        id: `incomplete:ai:${entry.id}`,
        category: "incomplete_periods",
        severity: mismatch ? "error" : "warning",
        title: mismatch
          ? "Import de coûts fournisseur incohérent"
          : stoppedEarly
            ? "Import de coûts fournisseur arrêté avant la fin"
            : "Import de coûts fournisseur incomplet",
        detail: `${entry.provider} · rapprochement ${entry.reconciliation ?? "inconnu"}${stopped(entry.stoppedBy) ? ` · arrêt ${entry.stoppedBy}` : ""}.`,
        href: "/ai-costs/import",
        hrefLabel: "Ouvrir l'import des coûts",
      });
    } else if (
      stopped(entry.stoppedBy) ||
      entry.seats === "INCOMPLETE"
    ) {
      findings.push({
        id: `incomplete:ai:${entry.id}`,
        category: "incomplete_periods",
        severity: "warning",
        title: "Import d'usage IA incomplet",
        detail: `${entry.provider} · ${entry.seats === "INCOMPLETE" ? "liste des sièges non lue en entier" : `arrêt ${entry.stoppedBy}`}.`,
        href: "/ai-costs/import",
        hrefLabel: "Ouvrir l'import des coûts",
      });
    }
  }

  return findings;
}
