import Decimal from "decimal.js";
import { z } from "zod";
import {
  formatDateOnly,
  formatInstant,
  formatMonthLabel,
  parseDateOnly,
  parseMonthKey,
} from "@/lib/dates";
import {
  assertCurrency,
  DEFAULT_CURRENCY,
  formatMoney,
  type Currency,
} from "@/lib/money";
import type { ModuleKey } from "@/modules/catalog/catalog";

/**
 * Alert engine — shared contract (BP-05).
 *
 * An alert is an **observation** about data the owner already has: no rule ever writes
 * to the ledger, and a rule that cannot read its data stays silent instead of guessing.
 * Only deterministic rules run here; statistical heuristics are explicitly out of scope
 * for this first pass.
 *
 * What is stored is not the sentence but its inputs (`inputs`, strings only: amounts,
 * names, dates, computed gaps). The French reason displayed on screen is recomputed from
 * those inputs by `describeAlert`, so a forged request can never write the text a page
 * shows — and a wording change never needs a migration.
 *
 * Duplicates are suppressed by the `fingerprint`: rule + entity + period, unique per
 * owner. A dismissed alert stays dismissed while the condition holds; once the condition
 * resolves, a later re-trigger opens a new episode (`triggeredAt` resets).
 */

/** The watched situations. Kept in sync with the `AlertKind` enum in the schema. */
export const ALERT_KINDS = [
  "LOW_BALANCE",
  "BUDGET_OVERRUN",
  "BUDGET_THRESHOLD",
  "UNUSUAL_EXPENSE",
  "STALE_INTEGRATION",
  "OVERDUE_EVENT",
  "AI_BUDGET_OVERRUN",
  "AI_BUDGET_THRESHOLD",
  "OVERDUE_INVOICE",
  "PAYMENT_DELAY_PATTERN",
  "CLIENT_CONCENTRATION",
  "RUNWAY_DETERIORATION",
  "UPCOMING_OBLIGATION",
  "PROJECT_BUDGET_OVERRUN",
  "PROJECT_MARGIN_EROSION",
  "GROWING_REWORK",
  "AI_COST_ACCEPTANCE_DROP",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/**
 * The module whose data each rule reads. An alert of an inactive module is not shown nor
 * exported: its stored episode stays as it is and reappears once the module is back.
 */
export const ALERT_KIND_MODULES: Record<AlertKind, ModuleKey> = {
  LOW_BALANCE: "budget",
  BUDGET_OVERRUN: "budget",
  BUDGET_THRESHOLD: "budget",
  UNUSUAL_EXPENSE: "budget",
  STALE_INTEGRATION: "development",
  OVERDUE_EVENT: "real-estate",
  AI_BUDGET_OVERRUN: "ai-costs",
  AI_BUDGET_THRESHOLD: "ai-costs",
  OVERDUE_INVOICE: "micro-business",
  PAYMENT_DELAY_PATTERN: "micro-business",
  CLIENT_CONCENTRATION: "micro-business",
  RUNWAY_DETERIORATION: "micro-business",
  UPCOMING_OBLIGATION: "micro-business",
  PROJECT_BUDGET_OVERRUN: "micro-business",
  PROJECT_MARGIN_EROSION: "micro-business",
  GROWING_REWORK: "agents",
  AI_COST_ACCEPTANCE_DROP: "agents",
};

/**
 * Alert kinds whose stored inputs carry confidential costs, margins or revenue (M15):
 * their episodes are shown, counted and exported only with `read-internal-rates`.
 */
const CONFIDENTIAL_ALERT_KINDS: ReadonlySet<AlertKind> = new Set<AlertKind>([
  "PROJECT_BUDGET_OVERRUN",
  "PROJECT_MARGIN_EROSION",
  "AI_COST_ACCEPTANCE_DROP",
]);

export function isAlertVisible(
  kind: AlertKind,
  modules: readonly ModuleKey[],
  options: { canReadConfidential?: boolean } = {},
): boolean {
  if (!modules.includes(ALERT_KIND_MODULES[kind])) return false;
  if (CONFIDENTIAL_ALERT_KINDS.has(kind) && options.canReadConfidential !== true) return false;
  return true;
}

export const ALERT_KIND_LABELS: Record<AlertKind, string> = {
  LOW_BALANCE: "Solde bas",
  BUDGET_OVERRUN: "Dépassement de budget",
  BUDGET_THRESHOLD: "Seuil de budget atteint",
  UNUSUAL_EXPENSE: "Dépense au-dessus du seuil",
  STALE_INTEGRATION: "Synchronisation ancienne",
  OVERDUE_EVENT: "Échéance dépassée",
  AI_BUDGET_OVERRUN: "Dépassement de budget IA",
  AI_BUDGET_THRESHOLD: "Seuil de budget IA atteint",
  OVERDUE_INVOICE: "Facture en retard",
  PAYMENT_DELAY_PATTERN: "Retards de paiement récurrents",
  CLIENT_CONCENTRATION: "Concentration client",
  RUNWAY_DETERIORATION: "Détérioration de la trésorerie",
  UPCOMING_OBLIGATION: "Obligation à venir",
  PROJECT_BUDGET_OVERRUN: "Dépassement de l'estimé",
  PROJECT_MARGIN_EROSION: "Marge sous la cible",
  GROWING_REWORK: "Reprise en hausse",
  AI_COST_ACCEPTANCE_DROP: "Coût IA en hausse, acceptation en baisse",
};

/** The lifecycle. Kept in sync with the `AlertStatus` enum in the schema. */
export const ALERT_STATUSES = ["ACTIVE", "DISMISSED", "RESOLVED"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export const ALERT_STATUS_LABELS: Record<AlertStatus, string> = {
  ACTIVE: "Active",
  DISMISSED: "Écartée",
  RESOLVED: "Résolue",
};

/** Message inputs as stored: plain strings and nulls, never free text to display as-is. */
export type AlertInputs = Record<string, string | null>;

/** One condition an evaluation found true, before it meets the stored rows. */
export type AlertCandidate = {
  kind: AlertKind;
  /** Rule + entity + period: the identity that keeps duplicates out. */
  fingerprint: string;
  inputs: AlertInputs;
};

/*
 * Fingerprints. The entity identifies *what* is watched, the period bounds the episode:
 * an overrun is re-asked every month, a low balance is re-asked whenever it happens.
 */

export function lowBalanceFingerprint(accountId: string): string {
  return `low-balance:${accountId}`;
}

export function budgetOverrunFingerprint(
  categoryId: string,
  currency: Currency,
  monthKey: string,
): string {
  return `budget-overrun:${categoryId}:${currency}:${monthKey}`;
}

/**
 * The threshold rule is complementary to the overrun one, never a duplicate: it fires
 * while the budget is **not** exceeded yet (see `evaluateBudgetThreshold`), so an
 * episode resolves the moment the overrun one opens.
 */
export function budgetThresholdFingerprint(
  categoryId: string,
  currency: Currency,
  monthKey: string,
): string {
  return `budget-threshold:${categoryId}:${currency}:${monthKey}`;
}

export function unusualExpenseFingerprint(transactionId: string): string {
  return `unusual-expense:${transactionId}`;
}

export function staleIntegrationFingerprint(connectionId: string): string {
  return `stale-integration:${connectionId}`;
}

export function overdueEventFingerprint(cashflowId: string): string {
  return `overdue-event:${cashflowId}`;
}

export function overdueInvoiceFingerprint(source: "MANUAL" | "IMPORTED", invoiceId: string): string {
  return `overdue-invoice:${source.toLowerCase()}:${invoiceId}`;
}

export function paymentDelayPatternFingerprint(): string {
  return "payment-delay-pattern";
}

export function clientConcentrationFingerprint(currency: string, clientKey: string): string {
  return `client-concentration:${currency}:${clientKey}`;
}

export function runwayDeteriorationFingerprint(currency: string): string {
  return `runway-deterioration:${currency}`;
}

export function upcomingObligationFingerprint(expenseId: string, dueDate: string): string {
  return `upcoming-obligation:${expenseId}:${dueDate}`;
}

export function projectBudgetOverrunFingerprint(
  projectId: string,
  currency: string,
  monthKey: string,
): string {
  return `project-budget-overrun:${projectId}:${currency}:${monthKey}`;
}

export function projectMarginErosionFingerprint(
  projectId: string,
  currency: string,
  monthKey: string,
): string {
  return `project-margin-erosion:${projectId}:${currency}:${monthKey}`;
}

export function growingReworkFingerprint(monthKey: string): string {
  return `growing-rework:${monthKey}`;
}

export function aiCostAcceptanceFingerprint(currency: string, monthKey: string): string {
  return `ai-cost-acceptance:${currency}:${monthKey}`;
}

/*
 * Reason rendering, from the stored inputs only.
 */

export type AlertTone = "warning" | "negative";

export type DescribedAlert = {
  title: string;
  reason: string;
  tone: AlertTone;
};

/** Pluralised French day count: "1 jour", "3 jours". */
function daysLabel(count: string): string {
  return count === "1" ? "1 jour" : `${count} jours`;
}

function decimalString(value: string): Decimal | null {
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function money(value: string, currency: string): string | null {
  const parsed = decimalString(value);
  if (parsed === null) return null;

  try {
    return formatMoney({ amount: parsed, currency: assertCurrency(currency) });
  } catch {
    // Imported billing currencies may be outside the budget list (JPY, KWD...). The
    // exact decimal and currency code still render honestly, never as unreadable.
    const code = currency.toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return null;
    try {
      return new Intl.NumberFormat("fr-FR", { style: "currency", currency: code }).format(
        parsed.toNumber(),
      );
    } catch {
      return `${parsed.toFixed()} ${code}`;
    }
  }
}

/** "6.7" → "6,7" — display only; the stored figure keeps its exact value. */
function frenchNumber(value: string, maximumFractionDigits = 1): string {
  const parsed = decimalString(value);
  if (parsed === null) {
    return value;
  }

  return new Intl.NumberFormat("fr-FR", { maximumFractionDigits }).format(parsed.toNumber());
}

const LOW_BALANCE_INPUTS = z.object({
  accountName: z.string(),
  currency: z.string(),
  balance: z.string(),
  threshold: z.string(),
});

function describeLowBalance(inputs: z.infer<typeof LOW_BALANCE_INPUTS>): DescribedAlert {
  const balance = money(inputs.balance, inputs.currency);
  const threshold = money(inputs.threshold, inputs.currency);

  if (balance === null || threshold === null) {
    return unreadable("Solde bas");
  }

  const isNegative = (decimalString(inputs.balance) ?? new Decimal(0)).lessThan(0);

  return {
    title: ALERT_KIND_LABELS.LOW_BALANCE,
    reason: isNegative
      ? `Le solde de « ${inputs.accountName} » est négatif : ${balance}.`
      : `Le solde de « ${inputs.accountName} » est de ${balance}, sous le seuil configuré de ${threshold}.`,
    tone: isNegative ? "negative" : "warning",
  };
}

const BUDGET_OVERRUN_INPUTS = z.object({
  categoryName: z.string(),
  currency: z.string(),
  month: z.string(),
  planned: z.string(),
  actual: z.string(),
  overrun: z.string(),
  overrunPercent: z.string(),
});

function describeBudgetOverrun(inputs: z.infer<typeof BUDGET_OVERRUN_INPUTS>): DescribedAlert {
  const planned = money(inputs.planned, inputs.currency);
  const actual = money(inputs.actual, inputs.currency);
  const overrun = money(inputs.overrun, inputs.currency);

  if (planned === null || actual === null || overrun === null) {
    return unreadable(ALERT_KIND_LABELS.BUDGET_OVERRUN);
  }

  let monthLabel = inputs.month;
  try {
    const { year, month } = parseMonthKey(inputs.month);
    monthLabel = formatMonthLabel(year, month);
  } catch {
    // Keep the raw key: a label is display, never a reason to crash.
  }

  return {
    title: ALERT_KIND_LABELS.BUDGET_OVERRUN,
    reason: `Budget « ${inputs.categoryName} » (${inputs.currency}, ${monthLabel}) : ${actual} réalisés pour ${planned} planifiés, soit un dépassement de ${overrun} (${frenchNumber(inputs.overrunPercent)} %).`,
    tone: "negative",
  };
}

const BUDGET_THRESHOLD_INPUTS = z.object({
  categoryName: z.string(),
  currency: z.string(),
  month: z.string(),
  planned: z.string(),
  actual: z.string(),
  percent: z.string(),
  thresholdPercent: z.string(),
});

function describeBudgetThreshold(inputs: z.infer<typeof BUDGET_THRESHOLD_INPUTS>): DescribedAlert {
  const planned = money(inputs.planned, inputs.currency);
  const actual = money(inputs.actual, inputs.currency);

  if (planned === null || actual === null) {
    return unreadable(ALERT_KIND_LABELS.BUDGET_THRESHOLD);
  }

  let monthLabel = inputs.month;
  try {
    const { year, month } = parseMonthKey(inputs.month);
    monthLabel = formatMonthLabel(year, month);
  } catch {
    // Keep the raw key: a label is display, never a reason to crash.
  }

  return {
    title: ALERT_KIND_LABELS.BUDGET_THRESHOLD,
    reason: `Budget « ${inputs.categoryName} » (${inputs.currency}, ${monthLabel}) : ${actual} réalisés pour ${planned} planifiés, soit ${frenchNumber(inputs.percent)} % du budget — le seuil d'alerte de ${frenchNumber(inputs.thresholdPercent)} % est atteint, sans dépassement pour l'instant.`,
    tone: "warning",
  };
}

const UNUSUAL_EXPENSE_INPUTS = z.object({
  label: z.string(),
  amount: z.string(),
  currency: z.string(),
  date: z.string(),
  threshold: z.string(),
});

function describeUnusualExpense(inputs: z.infer<typeof UNUSUAL_EXPENSE_INPUTS>): DescribedAlert {
  const amount = money(inputs.amount, inputs.currency);
  const threshold = money(inputs.threshold, inputs.currency);

  if (amount === null || threshold === null) {
    return unreadable(ALERT_KIND_LABELS.UNUSUAL_EXPENSE);
  }

  let dateLabel = inputs.date;
  try {
    dateLabel = formatDateOnly(parseDateOnly(inputs.date));
  } catch {
    // Same rule: a malformed date is display noise, not a crash.
  }

  return {
    title: ALERT_KIND_LABELS.UNUSUAL_EXPENSE,
    reason: `Dépense « ${inputs.label} » de ${amount} le ${dateLabel} : au niveau ou au-dessus du seuil de ${threshold}.`,
    tone: "warning",
  };
}

const STALE_INTEGRATION_INPUTS = z.object({
  provider: z.string(),
  instance: z.string(),
  lastSyncedAt: z.string(),
  daysSince: z.string(),
  thresholdDays: z.string(),
});

function describeStaleIntegration(inputs: z.infer<typeof STALE_INTEGRATION_INPUTS>): DescribedAlert {
  const providerLabel = inputs.provider === "GITHUB" ? "GitHub" : inputs.provider === "GITLAB" ? "GitLab" : inputs.provider;
  const lastSynced = new Date(inputs.lastSyncedAt);
  const lastSyncedLabel = Number.isNaN(lastSynced.getTime())
    ? inputs.lastSyncedAt
    : formatInstant(lastSynced);

  return {
    title: ALERT_KIND_LABELS.STALE_INTEGRATION,
    reason: `${providerLabel} (${inputs.instance}) : dernière synchronisation réussie le ${lastSyncedLabel}, il y a ${daysLabel(inputs.daysSince)} (seuil : ${daysLabel(inputs.thresholdDays)}).`,
    tone: "warning",
  };
}

const OVERDUE_EVENT_INPUTS = z.object({
  propertyName: z.string(),
  label: z.string(),
  currency: z.string(),
  amount: z.string().nullable(),
  dueDate: z.string(),
  daysLate: z.string(),
  thresholdDays: z.string(),
});

function describeOverdueEvent(inputs: z.infer<typeof OVERDUE_EVENT_INPUTS>): DescribedAlert {
  let dueDateLabel = inputs.dueDate;
  try {
    dueDateLabel = formatDateOnly(parseDateOnly(inputs.dueDate));
  } catch {
    // Display-only fallback, as above.
  }

  const amount =
    inputs.amount === null
      ? "montant inconnu"
      : (money(inputs.amount, inputs.currency) ?? "montant inconnu");

  const grace =
    inputs.thresholdDays === "0"
      ? ""
      : ` (grâce de ${daysLabel(inputs.thresholdDays)} appliquée)`;

  return {
    title: ALERT_KIND_LABELS.OVERDUE_EVENT,
    reason: `« ${inputs.label} » (${inputs.propertyName}) : échéance du ${dueDateLabel}, dépassée de ${daysLabel(inputs.daysLate)}${grace} — ${amount} non réglé.`,
    tone: "warning",
  };
}

const AI_BUDGET_INPUTS = z.object({
  scope: z.string(),
  currency: z.string(),
  month: z.string(),
  planned: z.string(),
  actual: z.string(),
});

const AI_BUDGET_OVERRUN_INPUTS = AI_BUDGET_INPUTS.extend({
  overrun: z.string(),
  overrunPercent: z.string(),
});

const AI_BUDGET_THRESHOLD_INPUTS = AI_BUDGET_INPUTS.extend({
  percent: z.string(),
  thresholdPercent: z.string(),
});

function monthLabelOf(monthKey: string): string {
  try {
    const { year, month } = parseMonthKey(monthKey);
    return formatMonthLabel(year, month);
  } catch {
    return monthKey;
  }
}

function describeAiBudgetOverrun(inputs: z.infer<typeof AI_BUDGET_OVERRUN_INPUTS>): DescribedAlert {
  const planned = money(inputs.planned, inputs.currency);
  const actual = money(inputs.actual, inputs.currency);
  const overrun = money(inputs.overrun, inputs.currency);

  if (planned === null || actual === null || overrun === null) {
    return unreadable(ALERT_KIND_LABELS.AI_BUDGET_OVERRUN);
  }

  return {
    title: ALERT_KIND_LABELS.AI_BUDGET_OVERRUN,
    reason: `Budget IA ${inputs.scope} (${inputs.currency}, ${monthLabelOf(inputs.month)}) : ${actual} dépensés pour ${planned} prévus, soit un dépassement de ${overrun} (${frenchNumber(inputs.overrunPercent)} %).`,
    tone: "negative",
  };
}

function describeAiBudgetThreshold(inputs: z.infer<typeof AI_BUDGET_THRESHOLD_INPUTS>): DescribedAlert {
  const planned = money(inputs.planned, inputs.currency);
  const actual = money(inputs.actual, inputs.currency);

  if (planned === null || actual === null) {
    return unreadable(ALERT_KIND_LABELS.AI_BUDGET_THRESHOLD);
  }

  return {
    title: ALERT_KIND_LABELS.AI_BUDGET_THRESHOLD,
    reason: `Budget IA ${inputs.scope} (${inputs.currency}, ${monthLabelOf(inputs.month)}) : ${actual} dépensés pour ${planned} prévus, soit ${frenchNumber(inputs.percent)} % — le seuil d'alerte de ${frenchNumber(inputs.thresholdPercent)} % est atteint, sans dépassement pour l'instant.`,
    tone: "warning",
  };
}

const OVERDUE_INVOICE_INPUTS = z.object({
  invoiceId: z.string(),
  source: z.string(),
  reference: z.string(),
  clientName: z.string().nullable(),
  currency: z.string(),
  outstanding: z.string(),
  dueDate: z.string(),
  daysLate: z.string(),
  thresholdDays: z.string(),
});

function describeOverdueInvoice(inputs: z.infer<typeof OVERDUE_INVOICE_INPUTS>): DescribedAlert {
  const outstanding = money(inputs.outstanding, inputs.currency);
  if (outstanding === null) return unreadable(ALERT_KIND_LABELS.OVERDUE_INVOICE);

  let dueDateLabel = inputs.dueDate;
  try {
    dueDateLabel = formatDateOnly(parseDateOnly(inputs.dueDate));
  } catch {
    // Display-only fallback.
  }
  const client = inputs.clientName ? ` (${inputs.clientName})` : "";
  const grace =
    inputs.thresholdDays === "0"
      ? ""
      : ` ; grâce de ${daysLabel(inputs.thresholdDays)} appliquée`;

  return {
    title: ALERT_KIND_LABELS.OVERDUE_INVOICE,
    reason: `${inputs.reference}${client} : échéance du ${dueDateLabel}, dépassée de ${daysLabel(inputs.daysLate)}${grace} — ${outstanding} encore dû.`,
    tone: "negative",
  };
}

const PAYMENT_DELAY_PATTERN_INPUTS = z.object({
  sampleCount: z.string(),
  meanDelayDays: z.string(),
  thresholdDays: z.string(),
});

function describePaymentDelayPattern(
  inputs: z.infer<typeof PAYMENT_DELAY_PATTERN_INPUTS>,
): DescribedAlert {
  return {
    title: ALERT_KIND_LABELS.PAYMENT_DELAY_PATTERN,
    reason: `Factures soldées : ${inputs.sampleCount} facture(s), retard moyen de ${daysLabel(inputs.meanDelayDays)} (moyenne arrondie), au seuil configuré de ${daysLabel(inputs.thresholdDays)}.`,
    tone: "warning",
  };
}

const CLIENT_CONCENTRATION_INPUTS = z.object({
  currency: z.string(),
  clientName: z.string().nullable(),
  sharePercent: z.string(),
  largestAmount: z.string(),
  totalOutstanding: z.string(),
  clientCount: z.string(),
  thresholdPercent: z.string(),
});

function describeClientConcentration(
  inputs: z.infer<typeof CLIENT_CONCENTRATION_INPUTS>,
): DescribedAlert {
  const largest = money(inputs.largestAmount, inputs.currency);
  const total = money(inputs.totalOutstanding, inputs.currency);
  if (largest === null || total === null) {
    return unreadable(ALERT_KIND_LABELS.CLIENT_CONCENTRATION);
  }

  const client = inputs.clientName ? `« ${inputs.clientName} »` : "Un client non nommé";
  return {
    title: ALERT_KIND_LABELS.CLIENT_CONCENTRATION,
    reason: `Créances en ${inputs.currency} : ${client} représente ${frenchNumber(inputs.sharePercent)} % du total en attente (${largest} sur ${total}, ${inputs.clientCount} clients). Seuil configuré : ${frenchNumber(inputs.thresholdPercent)} %.`,
    tone: "warning",
  };
}

const RUNWAY_DETERIORATION_INPUTS = z.object({
  currency: z.string(),
  horizonDays: z.string(),
  inflows: z.string(),
  outflows: z.string(),
  runwayDays: z.string(),
  thresholdDays: z.string(),
});

function describeRunwayDeterioration(
  inputs: z.infer<typeof RUNWAY_DETERIORATION_INPUTS>,
): DescribedAlert {
  const inflows = money(inputs.inflows, inputs.currency);
  const outflows = money(inputs.outflows, inputs.currency);
  if (inflows === null || outflows === null) {
    return unreadable(ALERT_KIND_LABELS.RUNWAY_DETERIORATION);
  }

  return {
    title: ALERT_KIND_LABELS.RUNWAY_DETERIORATION,
    reason: `Trésorerie prévisionnelle en ${inputs.currency} sur ${inputs.horizonDays} jours : ${inflows} attendus pour ${outflows} de décaissements prévus, soit ${frenchNumber(inputs.runwayDays)} jours couverts — sous le seuil de ${frenchNumber(inputs.thresholdDays)} jours.`,
    tone: "warning",
  };
}

const UPCOMING_OBLIGATION_INPUTS = z.object({
  expenseId: z.string(),
  label: z.string(),
  kind: z.string(),
  currency: z.string(),
  amount: z.string(),
  dueDate: z.string(),
  daysUntil: z.string(),
  thresholdDays: z.string(),
});

const BUSINESS_EXPENSE_KIND_LABELS: Record<string, string> = {
  EXPENSE: "Charge récurrente",
  OBLIGATION: "Obligation",
  RESERVE: "Enveloppe de réserve",
};

function describeUpcomingObligation(
  inputs: z.infer<typeof UPCOMING_OBLIGATION_INPUTS>,
): DescribedAlert {
  const amount = money(inputs.amount, inputs.currency);
  if (amount === null) return unreadable(ALERT_KIND_LABELS.UPCOMING_OBLIGATION);

  let dueDateLabel = inputs.dueDate;
  try {
    dueDateLabel = formatDateOnly(parseDateOnly(inputs.dueDate));
  } catch {
    // Display-only fallback.
  }
  const kindLabel = BUSINESS_EXPENSE_KIND_LABELS[inputs.kind] ?? "Obligation";
  const when =
    inputs.daysUntil === "0" ? "aujourd'hui" : `dans ${daysLabel(inputs.daysUntil)}`;

  return {
    title: ALERT_KIND_LABELS.UPCOMING_OBLIGATION,
    reason: `${kindLabel} « ${inputs.label} » : ${amount} à échéance le ${dueDateLabel} (${when}).`,
    tone: "warning",
  };
}

const PROJECT_BUDGET_OVERRUN_INPUTS = z.object({
  projectName: z.string(),
  currency: z.string(),
  month: z.string(),
  impliedTotal: z.string(),
  retainedTotal: z.string(),
  overrun: z.string(),
  overrunPercent: z.string(),
  estimateDate: z.string(),
  thresholdPercent: z.string(),
});

function describeProjectBudgetOverrun(
  inputs: z.infer<typeof PROJECT_BUDGET_OVERRUN_INPUTS>,
): DescribedAlert {
  const implied = money(inputs.impliedTotal, inputs.currency);
  const retained = money(inputs.retainedTotal, inputs.currency);
  const overrun = money(inputs.overrun, inputs.currency);
  if (implied === null || retained === null || overrun === null) {
    return unreadable(ALERT_KIND_LABELS.PROJECT_BUDGET_OVERRUN);
  }

  let estimateDateLabel = inputs.estimateDate;
  try {
    estimateDateLabel = formatDateOnly(parseDateOnly(inputs.estimateDate));
  } catch {
    // Display-only fallback.
  }

  return {
    title: ALERT_KIND_LABELS.PROJECT_BUDGET_OVERRUN,
    reason: `Projet « ${inputs.projectName} » (${inputs.currency}, ${monthLabelOf(inputs.month)}) : coût final prévu ${retained} pour un coût final estimé à ${implied} (estimé du ${estimateDateLabel}), soit un dépassement de ${overrun} (${frenchNumber(inputs.overrunPercent)} %) au-delà de la marge de ${frenchNumber(inputs.thresholdPercent)} %.`,
    tone: "negative",
  };
}

const PROJECT_MARGIN_EROSION_INPUTS = z.object({
  projectName: z.string(),
  currency: z.string(),
  month: z.string(),
  revenue: z.string(),
  margin: z.string(),
  marginPercent: z.string(),
  thresholdPercent: z.string(),
});

function describeProjectMarginErosion(
  inputs: z.infer<typeof PROJECT_MARGIN_EROSION_INPUTS>,
): DescribedAlert {
  const revenue = money(inputs.revenue, inputs.currency);
  const margin = money(inputs.margin, inputs.currency);
  if (revenue === null || margin === null) {
    return unreadable(ALERT_KIND_LABELS.PROJECT_MARGIN_EROSION);
  }

  return {
    title: ALERT_KIND_LABELS.PROJECT_MARGIN_EROSION,
    reason: `Projet « ${inputs.projectName} » (${inputs.currency}, ${monthLabelOf(inputs.month)}) : marge sur coûts directs de ${margin} pour ${revenue} de revenu reconnu (${frenchNumber(inputs.marginPercent)} %), sous la cible de ${frenchNumber(inputs.thresholdPercent)} %.`,
    tone: "warning",
  };
}

const GROWING_REWORK_INPUTS = z.object({
  month: z.string(),
  previousMonth: z.string(),
  currentSignals: z.string(),
  previousSignals: z.string(),
  growthPercent: z.string(),
  thresholdPercent: z.string(),
});

function describeGrowingRework(inputs: z.infer<typeof GROWING_REWORK_INPUTS>): DescribedAlert {
  return {
    title: ALERT_KIND_LABELS.GROWING_REWORK,
    reason: `Signaux de reprise distincts en ${monthLabelOf(inputs.month)} : ${inputs.currentSignals} contre ${inputs.previousSignals} en ${monthLabelOf(inputs.previousMonth)} (+${frenchNumber(inputs.growthPercent)} %), au-delà du seuil de ${frenchNumber(inputs.thresholdPercent)} %.`,
    tone: "warning",
  };
}

const AI_COST_ACCEPTANCE_DROP_INPUTS = z.object({
  currency: z.string(),
  month: z.string(),
  previousMonth: z.string(),
  currentCost: z.string(),
  previousCost: z.string(),
  costGrowthPercent: z.string(),
  currentAcceptancePercent: z.string(),
  previousAcceptancePercent: z.string(),
  currentAccepted: z.string(),
  currentKnown: z.string(),
  previousAccepted: z.string(),
  previousKnown: z.string(),
  thresholdPercent: z.string(),
});

function describeAiCostAcceptanceDrop(
  inputs: z.infer<typeof AI_COST_ACCEPTANCE_DROP_INPUTS>,
): DescribedAlert {
  const currentCost = money(inputs.currentCost, inputs.currency);
  const previousCost = money(inputs.previousCost, inputs.currency);
  if (currentCost === null || previousCost === null) {
    return unreadable(ALERT_KIND_LABELS.AI_COST_ACCEPTANCE_DROP);
  }

  return {
    title: ALERT_KIND_LABELS.AI_COST_ACCEPTANCE_DROP,
    reason: `Coût IA en ${inputs.currency} en ${monthLabelOf(inputs.month)} : ${currentCost} contre ${previousCost} en ${monthLabelOf(inputs.previousMonth)} (+${frenchNumber(inputs.costGrowthPercent)} %), pendant que l'acceptation des runs passe de ${frenchNumber(inputs.previousAcceptancePercent)} % (${inputs.previousAccepted}/${inputs.previousKnown}) à ${frenchNumber(inputs.currentAcceptancePercent)} % (${inputs.currentAccepted}/${inputs.currentKnown}).`,
    tone: "warning",
  };
}

/** An alert whose stored inputs cannot be read is explained as such, never rendered blank. */
function unreadable(title: string): DescribedAlert {
  return {
    title,
    reason:
      "Données de l'alerte incomplètes : relancez une vérification pour la recalculer.",
    tone: "warning",
  };
}

/**
 * The French text of one alert, recomputed from its stored inputs.
 *
 * Unreadable inputs produce an honest "recalculate" message instead of an empty cell:
 * rows written by an older version or a hand-edited database must never crash a page.
 */
export function describeAlert(alert: { kind: AlertKind; inputs: unknown }): DescribedAlert {
  const parsed: Record<
    AlertKind,
    (value: unknown) => DescribedAlert
  > = {
    LOW_BALANCE: (value) => {
      const result = LOW_BALANCE_INPUTS.safeParse(value);
      return result.success ? describeLowBalance(result.data) : unreadable(ALERT_KIND_LABELS.LOW_BALANCE);
    },
    BUDGET_OVERRUN: (value) => {
      const result = BUDGET_OVERRUN_INPUTS.safeParse(value);
      return result.success ? describeBudgetOverrun(result.data) : unreadable(ALERT_KIND_LABELS.BUDGET_OVERRUN);
    },
    BUDGET_THRESHOLD: (value) => {
      const result = BUDGET_THRESHOLD_INPUTS.safeParse(value);
      return result.success ? describeBudgetThreshold(result.data) : unreadable(ALERT_KIND_LABELS.BUDGET_THRESHOLD);
    },
    UNUSUAL_EXPENSE: (value) => {
      const result = UNUSUAL_EXPENSE_INPUTS.safeParse(value);
      return result.success ? describeUnusualExpense(result.data) : unreadable(ALERT_KIND_LABELS.UNUSUAL_EXPENSE);
    },
    STALE_INTEGRATION: (value) => {
      const result = STALE_INTEGRATION_INPUTS.safeParse(value);
      return result.success ? describeStaleIntegration(result.data) : unreadable(ALERT_KIND_LABELS.STALE_INTEGRATION);
    },
    OVERDUE_EVENT: (value) => {
      const result = OVERDUE_EVENT_INPUTS.safeParse(value);
      return result.success ? describeOverdueEvent(result.data) : unreadable(ALERT_KIND_LABELS.OVERDUE_EVENT);
    },
    AI_BUDGET_OVERRUN: (value) => {
      const result = AI_BUDGET_OVERRUN_INPUTS.safeParse(value);
      return result.success ? describeAiBudgetOverrun(result.data) : unreadable(ALERT_KIND_LABELS.AI_BUDGET_OVERRUN);
    },
    AI_BUDGET_THRESHOLD: (value) => {
      const result = AI_BUDGET_THRESHOLD_INPUTS.safeParse(value);
      return result.success ? describeAiBudgetThreshold(result.data) : unreadable(ALERT_KIND_LABELS.AI_BUDGET_THRESHOLD);
    },
    OVERDUE_INVOICE: (value) => {
      const result = OVERDUE_INVOICE_INPUTS.safeParse(value);
      return result.success ? describeOverdueInvoice(result.data) : unreadable(ALERT_KIND_LABELS.OVERDUE_INVOICE);
    },
    PAYMENT_DELAY_PATTERN: (value) => {
      const result = PAYMENT_DELAY_PATTERN_INPUTS.safeParse(value);
      return result.success ? describePaymentDelayPattern(result.data) : unreadable(ALERT_KIND_LABELS.PAYMENT_DELAY_PATTERN);
    },
    CLIENT_CONCENTRATION: (value) => {
      const result = CLIENT_CONCENTRATION_INPUTS.safeParse(value);
      return result.success ? describeClientConcentration(result.data) : unreadable(ALERT_KIND_LABELS.CLIENT_CONCENTRATION);
    },
    RUNWAY_DETERIORATION: (value) => {
      const result = RUNWAY_DETERIORATION_INPUTS.safeParse(value);
      return result.success ? describeRunwayDeterioration(result.data) : unreadable(ALERT_KIND_LABELS.RUNWAY_DETERIORATION);
    },
    UPCOMING_OBLIGATION: (value) => {
      const result = UPCOMING_OBLIGATION_INPUTS.safeParse(value);
      return result.success ? describeUpcomingObligation(result.data) : unreadable(ALERT_KIND_LABELS.UPCOMING_OBLIGATION);
    },
    PROJECT_BUDGET_OVERRUN: (value) => {
      const result = PROJECT_BUDGET_OVERRUN_INPUTS.safeParse(value);
      return result.success ? describeProjectBudgetOverrun(result.data) : unreadable(ALERT_KIND_LABELS.PROJECT_BUDGET_OVERRUN);
    },
    PROJECT_MARGIN_EROSION: (value) => {
      const result = PROJECT_MARGIN_EROSION_INPUTS.safeParse(value);
      return result.success ? describeProjectMarginErosion(result.data) : unreadable(ALERT_KIND_LABELS.PROJECT_MARGIN_EROSION);
    },
    GROWING_REWORK: (value) => {
      const result = GROWING_REWORK_INPUTS.safeParse(value);
      return result.success ? describeGrowingRework(result.data) : unreadable(ALERT_KIND_LABELS.GROWING_REWORK);
    },
    AI_COST_ACCEPTANCE_DROP: (value) => {
      const result = AI_COST_ACCEPTANCE_DROP_INPUTS.safeParse(value);
      return result.success
        ? describeAiCostAcceptanceDrop(result.data)
        : unreadable(ALERT_KIND_LABELS.AI_COST_ACCEPTANCE_DROP);
    },
  };

  return parsed[alert.kind](alert.inputs);
}

/*
 * Rule configuration.
 */

export type AlertRuleConfig = {
  kind: AlertKind;
  enabled: boolean;
  /** Amount floor (LOW_BALANCE) or expense threshold (UNUSUAL_EXPENSE). */
  thresholdAmount: Decimal | null;
  /** The single currency an amount threshold applies to; null means "zero applies to all". */
  thresholdCurrency: Currency | null;
  /** Overrun margin, in percent of the planned amount (BUDGET_OVERRUN). */
  thresholdPercent: Decimal | null;
  /** Staleness, in days (STALE_INTEGRATION), or grace, in days (OVERDUE_EVENT). */
  thresholdDays: number | null;
};

/**
 * What each rule does, spelled out — the settings screen shows these lines next to the
 * fields, so a threshold is never a mystery.
 */
export const ALERT_RULE_DESCRIPTIONS: Record<AlertKind, string> = {
  LOW_BALANCE:
    "Déclenche quand le solde enregistré d'un compte passe sous son seuil. Un seuil défini sur le compte (onglet Comptes) est prioritaire et reste actif même si cette règle globale est désactivée ; à défaut, cette règle globale s'applique. Un compte sans aucune opération n'est pas « à zéro » : il n'est pas évalué. Un seuil global de zéro vaut pour toutes les devises ; un seuil supérieur ne compare que les comptes dans sa devise (aucune conversion n'est faite).",
  BUDGET_OVERRUN:
    "Déclenche quand le réalisé d'un budget de dépense dépasse le montant planifié du mois (règle du Suivi : remboursements déduits, opérations du mois uniquement). La marge est le pourcentage de dépassement à partir duquel l'alerte apparaît.",
  BUDGET_THRESHOLD:
    "Déclenche quand le réalisé d'un budget de dépense atteint le pourcentage configuré du montant planifié, sans l'avoir encore dépassé : c'est l'alerte préventive, avant le dépassement. Sur un même mois, elle se résout d'elle-même dès que le dépassement prend le relais. Un mois incomplètement lu ne produit aucune alerte.",
  UNUSUAL_EXPENSE:
    "Déclenche pour une dépense du mois en cours dont le montant atteint ou dépasse le seuil, dans sa devise. Les opérations portant une référence (prévisions confirmées, salaire) sont exclues : elles ne sont pas inhabituelles par construction. Seuil strictement positif requis.",
  STALE_INTEGRATION:
    "Déclenche quand la dernière synchronisation réussie d'une connexion dépasse le seuil en jours. Une connexion jamais synchronisée n'est pas « ancienne » : elle est signalée sur la page Intégrations.",
  OVERDUE_EVENT:
    "Déclenche quand une échéance de flux immobilier est dépassée et non réglée depuis plus de jours que la grâce accordée. La grâce de zéro déclenche dès le lendemain de l'échéance.",
  AI_BUDGET_OVERRUN:
    "Déclenche quand la dépense IA du mois civil (entrées du registre dont la période commence dans le mois, remboursements déduits) dépasse un budget IA (onglet Budgets des Coûts IA), dans sa devise — aucune conversion. La marge est le pourcentage de dépassement à partir duquel l'alerte apparaît. Un budget sans aucune entrée ce mois-ci reste silencieux.",
  AI_BUDGET_THRESHOLD:
    "Déclenche quand la dépense IA du mois atteint le pourcentage configuré d'un budget IA, sans l'avoir encore dépassé. Elle se résout d'elle-même dès que le dépassement prend le relais. Un budget sans aucune entrée ce mois-ci reste silencieux.",
  OVERDUE_INVOICE:
    "Déclenche pour une facture en attente dont l'échéance est dépassée depuis plus de jours que la grâce accordée : factures manuelles (module Revenus) et factures importées Stripe au statut OPEN. Une facture sans échéance reste silencieuse ; la grâce de zéro déclenche dès le lendemain de l'échéance. Une alerte par facture et par source ; une facture saisie manuellement et importée peut donc apparaître deux fois.",
  PAYMENT_DELAY_PATTERN:
    "Déclenche quand le retard moyen des factures manuelles soldées atteint le seuil en jours. Le retard d'une facture est le nombre de jours entre son échéance et son dernier encaissement (jamais négatif) ; la moyenne est arrondie au jour. Au moins 3 factures soldées sont requises, sinon la règle reste silencieuse ; les paiements Stripe ne sont pas rattachés aux factures et ne comptent pas.",
  CLIENT_CONCENTRATION:
    "Déclenche quand le plus gros client dépasse le seuil en pourcentage des créances en attente, par devise : créances manuelles restant dues et factures importées OPEN. Pourcentage = montant dû par le premier client ÷ total dû, × 100. Les factures sans client identifié sont ignorées ; au moins deux clients avec des créances et un total positif sont requis. Égalité départagée par nom puis identifiant.",
  RUNWAY_DETERIORATION:
    "Déclenche quand la couverture prévisionnelle en jours passe sous le seuil, par devise, selon le scénario de base du prévisionnel 30/60/90 (M16-04) : couverture = 90 × (encaissements constatés + estimés) ÷ décaissements prévus. Aucun solde bancaire n'est lu ; une devise sans décaissement prévu reste silencieuse.",
  UPCOMING_OBLIGATION:
    "Déclenche pour chaque échéance de charge récurrente, obligation ou enveloppe de réserve (module Charges) tombant entre aujourd'hui et le seuil en jours inclus. Une alerte par échéance et par date ; elle se résout d'elle-même une fois la date passée. Montants de planification uniquement.",
  PROJECT_BUDGET_OVERRUN:
    "Déclenche quand le coût final prévu d'un projet (règle de coût final v1, surcharge comprise) dépasse le coût final implicite du dernier estimé de reste à faire (coût direct réalisé à la date de l'estimé + reste à faire estimé) de plus que la marge configurée en pourcentage. Silencieux sans estimé, sans date de fin ou si le coût final n'est pas calculable ; une alerte par projet, devise et mois calendaire.",
  PROJECT_MARGIN_EROSION:
    "Déclenche quand la marge sur coûts directs d'un projet, sur le mois calendaire en cours jusqu'au jour d'arrêté (revenu reconnu et coût direct des règles de rentabilité v1), est strictement sous la marge cible configurée en pourcentage. Silencieux sans revenu reconnu positif dans le mois ; une alerte par projet, devise et mois calendaire.",
  GROWING_REWORK:
    "Déclenche quand le nombre de signaux de reprise distincts du mois calendaire en cours jusqu'au jour d'arrêté (REVERT, DEFECT ou ROLLBACK, dédupliqués par type et URL, datés par leur création) dépasse d'au moins le pourcentage configuré celui des mêmes jours du mois précédent (du 1er au jour d'arrêté, plafonné au dernier jour de ce mois). Le mois précédent doit porter au moins un signal, sinon la règle reste silencieuse ; une alerte par mois calendaire.",
  AI_COST_ACCEPTANCE_DROP:
    "Déclenche, par devise, quand le coût IA du mois calendaire en cours jusqu'au jour d'arrêté (entrées du registre classées IA : fournisseur IA ou étiquette ai, par période) augmente d'au moins le pourcentage configuré par rapport aux mêmes jours du mois précédent (du 1er au jour d'arrêté, plafonné au dernier jour de ce mois), pendant que le taux d'acceptation des runs sur cette même période (runs ACCEPTED ÷ runs au résultat connu, par création) baisse. Silencieux si le coût précédent est nul ou si l'une des deux périodes compte moins de 5 runs au résultat connu ; une alerte par devise et mois calendaire.",
};

/** Applied when no row is stored yet, so the engine runs before any configuration. */
export const ALERT_RULE_DEFAULTS: Record<AlertKind, AlertRuleConfig> = {
  LOW_BALANCE: {
    kind: "LOW_BALANCE",
    enabled: true,
    // Zero is meaningful in every currency: only overdrawn accounts are flagged.
    thresholdAmount: new Decimal(0),
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: null,
  },
  BUDGET_OVERRUN: {
    kind: "BUDGET_OVERRUN",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: new Decimal(0),
    thresholdDays: null,
  },
  BUDGET_THRESHOLD: {
    kind: "BUDGET_THRESHOLD",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    // Eighty percent of the envelope: late enough to be meaningful, early enough to act.
    thresholdPercent: new Decimal(80),
    thresholdDays: null,
  },
  UNUSUAL_EXPENSE: {
    kind: "UNUSUAL_EXPENSE",
    enabled: true,
    thresholdAmount: new Decimal(500),
    thresholdCurrency: DEFAULT_CURRENCY,
    thresholdPercent: null,
    thresholdDays: null,
  },
  STALE_INTEGRATION: {
    kind: "STALE_INTEGRATION",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: 1,
  },
  OVERDUE_EVENT: {
    kind: "OVERDUE_EVENT",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: 0,
  },
  AI_BUDGET_OVERRUN: {
    kind: "AI_BUDGET_OVERRUN",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: new Decimal(0),
    thresholdDays: null,
  },
  AI_BUDGET_THRESHOLD: {
    kind: "AI_BUDGET_THRESHOLD",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    // Same preventive level as the personal budgets.
    thresholdPercent: new Decimal(80),
    thresholdDays: null,
  },
  OVERDUE_INVOICE: {
    kind: "OVERDUE_INVOICE",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: 0,
  },
  PAYMENT_DELAY_PATTERN: {
    kind: "PAYMENT_DELAY_PATTERN",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: 15,
  },
  CLIENT_CONCENTRATION: {
    kind: "CLIENT_CONCENTRATION",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: new Decimal(50),
    thresholdDays: null,
  },
  RUNWAY_DETERIORATION: {
    kind: "RUNWAY_DETERIORATION",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: 30,
  },
  UPCOMING_OBLIGATION: {
    kind: "UPCOMING_OBLIGATION",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: 14,
  },
  PROJECT_BUDGET_OVERRUN: {
    kind: "PROJECT_BUDGET_OVERRUN",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    // Zero margin: any strict overrun of the implied estimate fires.
    thresholdPercent: new Decimal(0),
    thresholdDays: null,
  },
  PROJECT_MARGIN_EROSION: {
    kind: "PROJECT_MARGIN_EROSION",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    // Minimum target margin: 20 % of recognised revenue.
    thresholdPercent: new Decimal(20),
    thresholdDays: null,
  },
  GROWING_REWORK: {
    kind: "GROWING_REWORK",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    // A 50 % month-over-month increase in distinct rework signals.
    thresholdPercent: new Decimal(50),
    thresholdDays: null,
  },
  AI_COST_ACCEPTANCE_DROP: {
    kind: "AI_COST_ACCEPTANCE_DROP",
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    // A 20 % month-over-month AI cost increase while acceptance falls.
    thresholdPercent: new Decimal(20),
    thresholdDays: null,
  },
};

/** One stored rule row, as the repository returns it. */
export type AlertRuleRow = {
  kind: AlertKind;
  enabled: boolean;
  thresholdAmount: Decimal | null;
  thresholdCurrency: Currency | null;
  thresholdPercent: Decimal | null;
  thresholdDays: number | null;
};

/**
 * The effective configuration: stored rows over the defaults, one per kind, in the
 * canonical order. A missing row is not an error — it is the default rule.
 */
export function resolveAlertRules(rows: readonly AlertRuleRow[]): AlertRuleConfig[] {
  const byKind = new Map(rows.map((row) => [row.kind, row]));

  return ALERT_KINDS.map((kind) => {
    const defaults = ALERT_RULE_DEFAULTS[kind];
    const row = byKind.get(kind);

    if (!row) {
      return defaults;
    }

    return {
      kind,
      enabled: row.enabled,
      thresholdAmount: row.thresholdAmount ?? defaults.thresholdAmount,
      thresholdCurrency: row.thresholdCurrency ?? defaults.thresholdCurrency,
      thresholdPercent: row.thresholdPercent ?? defaults.thresholdPercent,
      thresholdDays: row.thresholdDays ?? defaults.thresholdDays,
    };
  });
}

/* Form contract, strings only like every other form of the app. */

const optionalCurrencyCode = z
  .string()
  .trim()
  .nullish()
  .transform((value, ctx) => {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    try {
      return assertCurrency(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "Devise non prise en charge." });
      return z.NEVER;
    }
  });

const optionalAmountField = z
  .string()
  .trim()
  .nullish()
  .transform((value, ctx) => {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    try {
      return new Decimal(value.replace(/\s/g, "").replace(",", "."));
    } catch {
      ctx.addIssue({ code: "custom", message: "Montant invalide. Exemple : 100,00." });
      return z.NEVER;
    }
  });

const optionalPercentField = optionalAmountField.superRefine((value, ctx) => {
  if (value === null) {
    return;
  }

  if (value.lessThan(0) || value.greaterThan(1000)) {
    ctx.addIssue({ code: "custom", message: "Pourcentage attendu entre 0 et 1000." });
  }
});

const optionalDaysField = z
  .string()
  .trim()
  .nullish()
  .transform((value, ctx) => {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 3650) {
      ctx.addIssue({ code: "custom", message: "Nombre de jours attendu entre 0 et 3650." });
      return z.NEVER;
    }

    return parsed;
  });

const amountRuleBlock = z.object({
  enabled: z.boolean(),
  thresholdAmount: optionalAmountField,
  thresholdCurrency: optionalCurrencyCode,
});

/**
 * The rules the settings form edits, one block per kind.
 *
 * A positive amount threshold without a currency is refused rather than guessed: the
 * app never converts, so the field says in which currency the threshold reads. A zero
 * threshold is allowed without one — zero means the same in every currency.
 */
export const alertRulesInputSchema = z.object({
  lowBalance: amountRuleBlock.superRefine((value, ctx) => {
    if (value.thresholdAmount === null) {
      return;
    }

    if (value.thresholdAmount.lessThan(0)) {
      ctx.addIssue({
        code: "custom",
        path: ["thresholdAmount"],
        message: "Le seuil ne peut pas être négatif.",
      });
    }

    if (value.thresholdAmount.greaterThan(0) && value.thresholdCurrency === null) {
      ctx.addIssue({
        code: "custom",
        path: ["thresholdCurrency"],
        message: "Devise requise pour un seuil supérieur à zéro.",
      });
    }
  }),
  budgetOverrun: z.object({
    enabled: z.boolean(),
    thresholdPercent: optionalPercentField,
  }),
  budgetThreshold: z.object({
    enabled: z.boolean(),
    thresholdPercent: optionalPercentField,
  }),
  unusualExpense: amountRuleBlock.superRefine((value, ctx) => {
    if (!value.enabled && value.thresholdAmount === null) {
      return;
    }

    if (value.thresholdAmount === null || !value.thresholdAmount.greaterThan(0)) {
      ctx.addIssue({
        code: "custom",
        path: ["thresholdAmount"],
        message: "Seuil strictement positif requis.",
      });
      return;
    }

    if (value.thresholdCurrency === null) {
      ctx.addIssue({
        code: "custom",
        path: ["thresholdCurrency"],
        message: "Devise requise : aucune conversion n'est faite.",
      });
    }
  }),
  staleIntegration: z
    .object({
      enabled: z.boolean(),
      thresholdDays: optionalDaysField,
    })
    .superRefine((value, ctx) => {
      // Zero days would call a fresh sync stale a second later; "not synced yet" is a
      // missing value, and the Integrations page already reports it.
      if (value.thresholdDays !== null && value.thresholdDays < 1) {
        ctx.addIssue({
          code: "custom",
          path: ["thresholdDays"],
          message: "Au moins 1 jour.",
        });
      }
    }),
  overdueEvent: z.object({
    enabled: z.boolean(),
    thresholdDays: optionalDaysField,
  }),
  aiBudgetOverrun: z.object({
    enabled: z.boolean(),
    thresholdPercent: optionalPercentField,
  }),
  aiBudgetThreshold: z.object({
    enabled: z.boolean(),
    thresholdPercent: optionalPercentField,
  }),
  overdueInvoice: z.object({
    enabled: z.boolean(),
    thresholdDays: optionalDaysField,
  }),
  paymentDelayPattern: z
    .object({
      enabled: z.boolean(),
      thresholdDays: optionalDaysField,
    })
    .superRefine((value, ctx) => {
      if (value.thresholdDays !== null && value.thresholdDays < 1) {
        ctx.addIssue({
          code: "custom",
          path: ["thresholdDays"],
          message: "Au moins 1 jour.",
        });
      }
    }),
  clientConcentration: z
    .object({
      enabled: z.boolean(),
      thresholdPercent: optionalPercentField,
    })
    .superRefine((value, ctx) => {
      if (
        value.thresholdPercent !== null &&
        (value.thresholdPercent.lessThanOrEqualTo(0) || value.thresholdPercent.greaterThan(100))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["thresholdPercent"],
          message: "Pourcentage attendu entre 1 et 100.",
        });
      }
    }),
  runwayDeterioration: z
    .object({
      enabled: z.boolean(),
      thresholdDays: optionalDaysField,
    })
    .superRefine((value, ctx) => {
      if (value.thresholdDays !== null && value.thresholdDays < 1) {
        ctx.addIssue({
          code: "custom",
          path: ["thresholdDays"],
          message: "Au moins 1 jour.",
        });
      }
    }),
  upcomingObligation: z.object({
    enabled: z.boolean(),
    thresholdDays: optionalDaysField,
  }),
  projectBudgetOverrun: z.object({
    enabled: z.boolean(),
    thresholdPercent: optionalPercentField,
  }),
  projectMarginErosion: z
    .object({
      enabled: z.boolean(),
      thresholdPercent: optionalPercentField,
    })
    .superRefine((value, ctx) => {
      if (
        value.thresholdPercent !== null &&
        (value.thresholdPercent.lessThan(0) || value.thresholdPercent.greaterThan(100))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["thresholdPercent"],
          message: "Pourcentage attendu entre 0 et 100.",
        });
      }
    }),
  growingRework: z.object({
    enabled: z.boolean(),
    thresholdPercent: optionalPercentField,
  }),
  aiCostAcceptance: z.object({
    enabled: z.boolean(),
    thresholdPercent: optionalPercentField,
  }),
});

export type AlertRulesInput = z.output<typeof alertRulesInputSchema>;

/**
 * The form's own field type: the schema's **input** side, field by field — the shape
 * react-hook-form edits before any conversion runs.
 */
export type AlertRulesFormValues = z.input<typeof alertRulesInputSchema>;

/**
 * The effective configuration prepared for the form, as strings — a `Decimal` cannot
 * cross into a client component.
 */
export function toAlertRulesFormValues(
  rules: readonly AlertRuleConfig[],
): AlertRulesFormValues {
  const byKind = new Map(rules.map((rule) => [rule.kind, rule]));
  const amount = (kind: AlertKind): string => byKind.get(kind)?.thresholdAmount?.toFixed(2) ?? "";

  return {
    lowBalance: {
      enabled: byKind.get("LOW_BALANCE")?.enabled ?? true,
      thresholdAmount: amount("LOW_BALANCE"),
      thresholdCurrency: byKind.get("LOW_BALANCE")?.thresholdCurrency ?? "",
    },
    budgetOverrun: {
      enabled: byKind.get("BUDGET_OVERRUN")?.enabled ?? true,
      thresholdPercent: byKind.get("BUDGET_OVERRUN")?.thresholdPercent?.toString() ?? "",
    },
    budgetThreshold: {
      enabled: byKind.get("BUDGET_THRESHOLD")?.enabled ?? true,
      thresholdPercent: byKind.get("BUDGET_THRESHOLD")?.thresholdPercent?.toString() ?? "",
    },
    unusualExpense: {
      enabled: byKind.get("UNUSUAL_EXPENSE")?.enabled ?? true,
      thresholdAmount: amount("UNUSUAL_EXPENSE"),
      thresholdCurrency: byKind.get("UNUSUAL_EXPENSE")?.thresholdCurrency ?? "",
    },
    staleIntegration: {
      enabled: byKind.get("STALE_INTEGRATION")?.enabled ?? true,
      thresholdDays: byKind.get("STALE_INTEGRATION")?.thresholdDays?.toString() ?? "",
    },
    overdueEvent: {
      enabled: byKind.get("OVERDUE_EVENT")?.enabled ?? true,
      thresholdDays: byKind.get("OVERDUE_EVENT")?.thresholdDays?.toString() ?? "",
    },
    aiBudgetOverrun: {
      enabled: byKind.get("AI_BUDGET_OVERRUN")?.enabled ?? true,
      thresholdPercent: byKind.get("AI_BUDGET_OVERRUN")?.thresholdPercent?.toString() ?? "",
    },
    aiBudgetThreshold: {
      enabled: byKind.get("AI_BUDGET_THRESHOLD")?.enabled ?? true,
      thresholdPercent: byKind.get("AI_BUDGET_THRESHOLD")?.thresholdPercent?.toString() ?? "",
    },
    overdueInvoice: {
      enabled: byKind.get("OVERDUE_INVOICE")?.enabled ?? true,
      thresholdDays: byKind.get("OVERDUE_INVOICE")?.thresholdDays?.toString() ?? "",
    },
    paymentDelayPattern: {
      enabled: byKind.get("PAYMENT_DELAY_PATTERN")?.enabled ?? true,
      thresholdDays: byKind.get("PAYMENT_DELAY_PATTERN")?.thresholdDays?.toString() ?? "",
    },
    clientConcentration: {
      enabled: byKind.get("CLIENT_CONCENTRATION")?.enabled ?? true,
      thresholdPercent: byKind.get("CLIENT_CONCENTRATION")?.thresholdPercent?.toString() ?? "",
    },
    runwayDeterioration: {
      enabled: byKind.get("RUNWAY_DETERIORATION")?.enabled ?? true,
      thresholdDays: byKind.get("RUNWAY_DETERIORATION")?.thresholdDays?.toString() ?? "",
    },
    upcomingObligation: {
      enabled: byKind.get("UPCOMING_OBLIGATION")?.enabled ?? true,
      thresholdDays: byKind.get("UPCOMING_OBLIGATION")?.thresholdDays?.toString() ?? "",
    },
    projectBudgetOverrun: {
      enabled: byKind.get("PROJECT_BUDGET_OVERRUN")?.enabled ?? true,
      thresholdPercent: byKind.get("PROJECT_BUDGET_OVERRUN")?.thresholdPercent?.toString() ?? "",
    },
    projectMarginErosion: {
      enabled: byKind.get("PROJECT_MARGIN_EROSION")?.enabled ?? true,
      thresholdPercent: byKind.get("PROJECT_MARGIN_EROSION")?.thresholdPercent?.toString() ?? "",
    },
    growingRework: {
      enabled: byKind.get("GROWING_REWORK")?.enabled ?? true,
      thresholdPercent: byKind.get("GROWING_REWORK")?.thresholdPercent?.toString() ?? "",
    },
    aiCostAcceptance: {
      enabled: byKind.get("AI_COST_ACCEPTANCE_DROP")?.enabled ?? true,
      thresholdPercent: byKind.get("AI_COST_ACCEPTANCE_DROP")?.thresholdPercent?.toString() ?? "",
    },
  };
}
