import Decimal from "decimal.js";
import { z } from "zod";
import { formatMoney, money, assertCurrency, SUPPORTED_CURRENCIES, type Currency } from "@/lib/money";
import type { AgentRunSignalKind } from "@/modules/agents/run";
import { calculateProfitability, type ProfitabilityInputs } from "@/modules/profitability/rules";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import {
  billingBehaviour,
  type BillingModel,
} from "./domain";
import { resolveProject, type ProjectMapping } from "./mapping";
import {
  resolveEffectiveRate,
  type BillingRateRecord,
  type InternalCostRateRecord,
} from "./rates";
import { statementOf, type RevenueDocumentRecord } from "./revenue";

/**
 * Commercial intervention suggestions (M17-05). Pure, no I/O and no clock.
 *
 * M15-06 (margin-risk alerts) and M15-04 are not implemented; these are local
 * deterministic rules over existing data, never alert episodes. All windowed signals
 * cover the trailing 90 calendar days ending `asOf` inclusive. Currencies are never
 * converted; missing data emits nothing; unmapped or ambiguous repositories are
 * ignored, never guessed.
 *
 * Rules and documented thresholds:
 * - SCOPE_REVIEW: non-archived billable project, recognised revenue > 0 in the
 *   profitability window and contribution margin ratio < 20 %; confidence by
 *   recognised invoice count in the window (1–2 LOW, 3–9 MEDIUM, ≥ 10 HIGH);
 * - RATE_REVIEW: non-archived client with a non-archived billable project, effective
 *   billing rate and effective internal cost rate for the current month in the same
 *   currency, billing rate strictly below the internal rate; confidence MEDIUM. The
 *   internal rate stays in evidence and never enters the client-facing draft body;
 * - BILLING_ACTION: project/currency with at least one OVERDUE invoice (statementOf)
 *   overdue by at least 30 days; confidence by overdue invoice count (1–2 LOW, 3–9
 *   MEDIUM, ≥ 10 HIGH);
 * - CHANGE_REQUEST: pull requests updated in the window, mapped to a non-archived
 *   billable project through repository-level mapping, with complete review lists;
 *   extra cycles = Σ(CHANGES_REQUESTED cycles − 1) for PRs with ≥ 2 cycles; fires
 *   when extra cycles ≥ 2; confidence 2–3 LOW, 4–7 MEDIUM, ≥ 8 HIGH;
 * - DELIVERY_INTERVENTION: distinct REVERT/DEFECT/ROLLBACK signal URLs created in
 *   the window and attributed through the run's linked pull-request repository to a
 *   non-archived billable project; fires when distinct signals ≥ 2; confidence 2–3
 *   LOW, 4–7 MEDIUM, ≥ 8 HIGH. Omitted when the agents module is inactive.
 *
 * Accepting records the decision and creates one draft only; nothing is ever sent.
 */

export const COMMERCIAL_INTERVENTION_KIND = "COMMERCIAL_INTERVENTION";
export const COMMERCIAL_INTERVENTION_FORMULA_VERSION = 1;
export const INTERVENTION_WINDOW_DAYS = 90;
export const SCOPE_MARGIN_THRESHOLD_PERCENT = 20;
export const BILLING_OVERDUE_MIN_DAYS = 30;
export const CHANGE_REQUEST_MIN_EXTRA_CYCLES = 2;
export const DELIVERY_MIN_SIGNALS = 2;

export const INTERVENTION_TYPES = [
  "SCOPE_REVIEW",
  "RATE_REVIEW",
  "BILLING_ACTION",
  "CHANGE_REQUEST",
  "DELIVERY_INTERVENTION",
] as const;
export type InterventionType = (typeof INTERVENTION_TYPES)[number];

export const INTERVENTION_LABELS: Record<InterventionType, string> = {
  SCOPE_REVIEW: "Revue de périmètre",
  RATE_REVIEW: "Revue de tarif",
  BILLING_ACTION: "Action de facturation",
  CHANGE_REQUEST: "Demande de modification",
  DELIVERY_INTERVENTION: "Revue de livraison",
};

export const INTERVENTION_DRAFT_KINDS = ["CHANGE_REQUEST", "NOTE"] as const;
export type InterventionDraftKind = (typeof INTERVENTION_DRAFT_KINDS)[number];

export type InterventionWindow = { from: string; to: string; days: number };

export type ScopeReviewEvidence = {
  type: "SCOPE_REVIEW";
  formulaVersion: number;
  window: InterventionWindow;
  thresholds: { marginPercent: string };
  projectId: string;
  projectName: string;
  currency: Currency;
  revenue: string;
  directCost: string;
  contributionMargin: string;
  marginPercent: string;
  revenueDocuments: number;
  costEntries: number;
};

export type RateReviewEvidence = {
  type: "RATE_REVIEW";
  formulaVersion: number;
  window: InterventionWindow;
  thresholds: { rule: "STRICTLY_BELOW_INTERNAL" };
  clientId: string;
  clientName: string;
  monthKey: string;
  currency: Currency;
  billingRate: string;
  internalCostRate: string;
  difference: string;
  belowPercent: string;
};

export type BillingActionEvidence = {
  type: "BILLING_ACTION";
  formulaVersion: number;
  window: InterventionWindow;
  thresholds: { overdueMinDays: number };
  projectId: string;
  projectName: string;
  clientId: string | null;
  clientName: string | null;
  currency: Currency;
  overdueInvoiceCount: number;
  totalOutstanding: string;
  maxOverdueDays: number;
  asOf: string;
};

export type ChangeRequestEvidence = {
  type: "CHANGE_REQUEST";
  formulaVersion: number;
  window: InterventionWindow;
  thresholds: { minExtraCycles: number };
  projectId: string;
  projectName: string;
  extraCycles: number;
  repeatedPrs: number;
  reworkCommits: number;
  reworkUnknownPrs: number;
};

export type DeliveryInterventionEvidence = {
  type: "DELIVERY_INTERVENTION";
  formulaVersion: number;
  window: InterventionWindow;
  thresholds: { minDistinctSignals: number };
  projectId: string;
  projectName: string;
  distinctSignals: number;
  revertSignals: number;
  defectSignals: number;
  rollbackSignals: number;
};

export type InterventionEvidence =
  | ScopeReviewEvidence
  | RateReviewEvidence
  | BillingActionEvidence
  | ChangeRequestEvidence
  | DeliveryInterventionEvidence;

export type InterventionAction = {
  type: typeof COMMERCIAL_INTERVENTION_KIND;
  intervention: InterventionType;
  /** Project or client identifier the intervention targets. */
  subjectId: string;
  currency: Currency | null;
  /** Stale-check value displayed with the proposal. */
  observedValue: string;
};

export type InterventionRecommendation = {
  kind: typeof COMMERCIAL_INTERVENTION_KIND;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: RecommendationConfidence;
  intervention: InterventionType;
  projectId: string | null;
  clientId: string | null;
  currency: Currency | null;
  proposedAction: InterventionAction;
  evidence: InterventionEvidence;
};

export type InterventionProjectInput = {
  id: string;
  name: string;
  clientId: string | null;
  clientName: string | null;
  billingModel: BillingModel;
  currency: Currency;
  archived: boolean;
};

export type InterventionClientInput = {
  id: string;
  name: string;
  archived: boolean;
};

export type InterventionPullRequestInput = {
  repository: string;
  providerUpdatedAt: Date;
  reviewsCount: number;
  commitsCount: number;
  firstReviewAt: Date | null;
  reviews: readonly { state: string }[];
  commits: readonly { committedAt: Date }[];
};

export type InterventionReworkSignalInput = {
  kind: AgentRunSignalKind;
  url: string;
  createdAt: Date;
  /** Repositories of the pull requests linked to the run; empty when unlinked. */
  repositories: readonly string[];
};

export type InterventionInput = {
  asOf: Date;
  periodKey: string;
  projects: readonly InterventionProjectInput[];
  clients: readonly InterventionClientInput[];
  mappings: readonly ProjectMapping[];
  billingRates: readonly BillingRateRecord[];
  internalRates: readonly InternalCostRateRecord[];
  revenueDocuments: readonly RevenueDocumentRecord[];
  profitabilityInputs: ProfitabilityInputs | null;
  pullRequests: readonly InterventionPullRequestInput[];
  reworkSignals: readonly InterventionReworkSignalInput[];
  includeAgents: boolean;
  decidedKeys?: ReadonlySet<string>;
};

export type InterventionSet = {
  recommendations: InterventionRecommendation[];
  window: InterventionWindow;
};

export type InterventionDraftContent = {
  kind: InterventionDraftKind;
  title: string;
  body: string;
  projectId: string | null;
  clientId: string | null;
  currency: string | null;
};

const DAY_MS = 86_400_000;

function utcDay(value: Date): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
  );
}

function dayNumber(value: Date): number {
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}

function inDayRange(value: Date, fromDay: Date, asOfDay: Date): boolean {
  const day = dayNumber(value);
  return day >= dayNumber(fromDay) && day <= dayNumber(asOfDay);
}

function countConfidence(count: number): RecommendationConfidence {
  if (count <= 2) return "LOW";
  return count <= 9 ? "MEDIUM" : "HIGH";
}

function severityConfidence(count: number): RecommendationConfidence {
  if (count <= 3) return "LOW";
  return count <= 7 ? "MEDIUM" : "HIGH";
}

function mappedBillableProject(
  mappings: readonly ProjectMapping[],
  repository: string,
  projects: ReadonlyMap<string, InterventionProjectInput>,
): InterventionProjectInput | null {
  const resolution = resolveProject(mappings, {
    repository,
    labels: [],
    milestone: null,
    branch: null,
    paths: [],
  });
  if (resolution.status !== "resolved") {
    return null;
  }
  const project = projects.get(resolution.projectId);
  if (!project || project.archived || !billingBehaviour(project.billingModel).billable) {
    return null;
  }
  return project;
}

export function interventionWindowRange(asOf: Date): {
  fromDay: Date;
  asOfDay: Date;
  endExclusive: Date;
  window: InterventionWindow;
} {
  const asOfDay = utcDay(asOf);
  const fromDay = new Date(
    asOfDay.getTime() - (INTERVENTION_WINDOW_DAYS - 1) * DAY_MS,
  );
  const endExclusive = new Date(asOfDay.getTime() + DAY_MS);
  return {
    fromDay,
    asOfDay,
    endExclusive,
    window: {
      from: fromDay.toISOString().slice(0, 10),
      to: asOfDay.toISOString().slice(0, 10),
      days: INTERVENTION_WINDOW_DAYS,
    },
  };
}

export function buildCommercialInterventions(input: InterventionInput): InterventionSet {
  const { fromDay, asOfDay, endExclusive, window } = interventionWindowRange(input.asOf);
  const decidedKeys = input.decidedKeys ?? new Set<string>();
  const projects = new Map(input.projects.map((project) => [project.id, project]));
  const recommendations: InterventionRecommendation[] = [];

  const add = (
    recommendation: Omit<InterventionRecommendation, "kind" | "periodKey" | "formulaVersion">,
  ) => {
    if (decidedKeys.has(recommendation.subjectKey)) {
      return;
    }
    recommendations.push({
      kind: COMMERCIAL_INTERVENTION_KIND,
      periodKey: input.periodKey,
      formulaVersion: COMMERCIAL_INTERVENTION_FORMULA_VERSION,
      ...recommendation,
    });
  };

  // SCOPE_REVIEW — low contribution margin on a billable project.
  if (input.profitabilityInputs) {
    const period = { from: fromDay, to: asOfDay };
    const result = calculateProfitability(input.profitabilityInputs, period);
    const revenueDocumentCounts = new Map<string, number>();
    for (const document of input.revenueDocuments) {
      if (document.kind !== "INVOICE") continue;
      const day = document.recognizedOn ?? document.issuedOn;
      if (!inDayRange(day, fromDay, asOfDay)) continue;
      const key = `${document.currency}|${document.projectId}`;
      revenueDocumentCounts.set(key, (revenueDocumentCounts.get(key) ?? 0) + 1);
    }
    const costEntryCounts = new Map<string, number>();
    for (const entry of input.profitabilityInputs.costEntries) {
      if (dayNumber(entry.periodStart) < dayNumber(fromDay) || dayNumber(entry.periodStart) > dayNumber(asOfDay)) {
        continue;
      }
      const touched = new Set<string>();
      if (entry.projectId) touched.add(entry.projectId);
      for (const allocation of entry.allocations) {
        if (allocation.projectId) touched.add(allocation.projectId);
      }
      for (const projectId of touched) {
        const key = `${entry.currency}|${projectId}`;
        costEntryCounts.set(key, (costEntryCounts.get(key) ?? 0) + 1);
      }
    }

    for (const line of result.projects) {
      const project = projects.get(line.projectId);
      if (
        !project ||
        project.archived ||
        !billingBehaviour(project.billingModel).billable ||
        !line.revenue.greaterThan(0)
      ) {
        continue;
      }
      const currency = assertCurrency(line.currency);
      const marginPercent = line.contributionMargin
        .dividedBy(line.revenue)
        .times(100)
        .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
      if (!marginPercent.lessThan(SCOPE_MARGIN_THRESHOLD_PERCENT)) {
        continue;
      }
      const key = `${currency}|${project.id}`;
      const revenueDocuments = revenueDocumentCounts.get(key) ?? 0;
      add({
        subjectKey: `SCOPE_REVIEW|${project.id}|${currency}`,
        confidence: countConfidence(revenueDocuments),
        intervention: "SCOPE_REVIEW",
        projectId: project.id,
        clientId: project.clientId,
        currency,
        proposedAction: {
          type: COMMERCIAL_INTERVENTION_KIND,
          intervention: "SCOPE_REVIEW",
          subjectId: project.id,
          currency,
          observedValue: marginPercent.toFixed(1),
        },
        evidence: {
          type: "SCOPE_REVIEW",
          formulaVersion: COMMERCIAL_INTERVENTION_FORMULA_VERSION,
          window,
          thresholds: { marginPercent: String(SCOPE_MARGIN_THRESHOLD_PERCENT) },
          projectId: project.id,
          projectName: project.name,
          currency,
          revenue: line.revenue.toFixed(2),
          directCost: line.directCost.toFixed(2),
          contributionMargin: line.contributionMargin.toFixed(2),
          marginPercent: marginPercent.toFixed(1),
          revenueDocuments,
          costEntries: costEntryCounts.get(key) ?? 0,
        },
      });
    }
  }

  // RATE_REVIEW — billing rate strictly below internal cost rate, same currency.
  const [periodYear, periodMonth] = input.periodKey.split("-").map(Number);
  for (const client of input.clients) {
    if (client.archived) continue;
    const hasBillableProject = input.projects.some(
      (project) =>
        project.clientId === client.id &&
        !project.archived &&
        billingBehaviour(project.billingModel).billable,
    );
    if (!hasBillableProject) continue;

    const billingRate = resolveEffectiveRate(
      input.billingRates.filter((rate) => rate.clientId === client.id),
      periodYear,
      periodMonth,
    );
    const internalRate = resolveEffectiveRate(input.internalRates, periodYear, periodMonth);
    if (!billingRate || !internalRate) continue;
    if (billingRate.currency !== internalRate.currency) continue;
    if (!billingRate.hourlyRate.lessThan(internalRate.hourlyRate)) continue;

    const currency = billingRate.currency;
    const difference = internalRate.hourlyRate.minus(billingRate.hourlyRate);
    const belowPercent = difference
      .dividedBy(internalRate.hourlyRate)
      .times(100)
      .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
    add({
      subjectKey: `RATE_REVIEW|${client.id}|${currency}`,
      confidence: "MEDIUM",
      intervention: "RATE_REVIEW",
      projectId: null,
      clientId: client.id,
      currency,
      proposedAction: {
        type: COMMERCIAL_INTERVENTION_KIND,
        intervention: "RATE_REVIEW",
        subjectId: client.id,
        currency,
        observedValue: belowPercent.toFixed(1),
      },
      evidence: {
        type: "RATE_REVIEW",
        formulaVersion: COMMERCIAL_INTERVENTION_FORMULA_VERSION,
        window,
        thresholds: { rule: "STRICTLY_BELOW_INTERNAL" },
        clientId: client.id,
        clientName: client.name,
        monthKey: input.periodKey,
        currency,
        billingRate: billingRate.hourlyRate.toFixed(2),
        internalCostRate: internalRate.hourlyRate.toFixed(2),
        difference: difference.toFixed(2),
        belowPercent: belowPercent.toFixed(1),
      },
    });
  }

  // BILLING_ACTION — invoices overdue by at least 30 days.
  type OverdueGroup = {
    projectId: string;
    projectName: string;
    clientId: string | null;
    clientName: string | null;
    currency: Currency;
    count: number;
    outstanding: Decimal;
    maxOverdueDays: number;
  };
  const overdueGroups = new Map<string, OverdueGroup>();
  for (const document of input.revenueDocuments) {
    if (document.kind !== "INVOICE") continue;
    const statement = statementOf(document, asOfDay);
    if (statement.status !== "OVERDUE" || statement.overdueDays < BILLING_OVERDUE_MIN_DAYS) {
      continue;
    }
    const project = projects.get(document.projectId);
    const currency = document.currency;
    const key = `${document.projectId}|${currency}`;
    const current = overdueGroups.get(key) ?? {
      projectId: document.projectId,
      projectName: project?.name ?? document.projectName,
      clientId: project?.clientId ?? document.clientId,
      clientName: project?.clientName ?? document.clientName,
      currency,
      count: 0,
      outstanding: new Decimal(0),
      maxOverdueDays: 0,
    };
    current.count += 1;
    current.outstanding = current.outstanding.plus(statement.outstanding);
    current.maxOverdueDays = Math.max(current.maxOverdueDays, statement.overdueDays);
    overdueGroups.set(key, current);
  }
  for (const group of overdueGroups.values()) {
    add({
      subjectKey: `BILLING_ACTION|${group.projectId}|${group.currency}`,
      confidence: countConfidence(group.count),
      intervention: "BILLING_ACTION",
      projectId: group.projectId,
      clientId: group.clientId,
      currency: group.currency,
      proposedAction: {
        type: COMMERCIAL_INTERVENTION_KIND,
        intervention: "BILLING_ACTION",
        subjectId: group.projectId,
        currency: group.currency,
        observedValue: group.outstanding.toFixed(2),
      },
      evidence: {
        type: "BILLING_ACTION",
        formulaVersion: COMMERCIAL_INTERVENTION_FORMULA_VERSION,
        window,
        thresholds: { overdueMinDays: BILLING_OVERDUE_MIN_DAYS },
        projectId: group.projectId,
        projectName: group.projectName,
        clientId: group.clientId,
        clientName: group.clientName,
        currency: group.currency,
        overdueInvoiceCount: group.count,
        totalOutstanding: group.outstanding.toFixed(2),
        maxOverdueDays: group.maxOverdueDays,
        asOf: window.to,
      },
    });
  }

  // CHANGE_REQUEST — repeated review cycles on project-mapped pull requests.
  type ChangeGroup = {
    project: InterventionProjectInput;
    extraCycles: number;
    repeatedPrs: number;
    reworkCommits: number;
    reworkUnknownPrs: number;
  };
  const changeGroups = new Map<string, ChangeGroup>();
  for (const pullRequest of input.pullRequests) {
    const updatedAt = pullRequest.providerUpdatedAt.getTime();
    if (updatedAt < fromDay.getTime() || updatedAt >= endExclusive.getTime()) {
      continue;
    }
    const project = mappedBillableProject(input.mappings, pullRequest.repository, projects);
    if (!project) continue;
    if (pullRequest.reviews.length < pullRequest.reviewsCount) {
      continue;
    }
    const cycles = pullRequest.reviews.filter(
      (review) => review.state === "CHANGES_REQUESTED",
    ).length;
    if (cycles < 2) continue;

    const group = changeGroups.get(project.id) ?? {
      project,
      extraCycles: 0,
      repeatedPrs: 0,
      reworkCommits: 0,
      reworkUnknownPrs: 0,
    };
    group.repeatedPrs += 1;
    group.extraCycles += cycles - 1;
    if (pullRequest.commits.length < pullRequest.commitsCount || pullRequest.firstReviewAt === null) {
      group.reworkUnknownPrs += 1;
    } else {
      group.reworkCommits += pullRequest.commits.filter(
        (commit) => commit.committedAt.getTime() > pullRequest.firstReviewAt!.getTime(),
      ).length;
    }
    changeGroups.set(project.id, group);
  }
  for (const group of changeGroups.values()) {
    if (group.extraCycles < CHANGE_REQUEST_MIN_EXTRA_CYCLES) {
      continue;
    }
    add({
      subjectKey: `CHANGE_REQUEST|${group.project.id}`,
      confidence: severityConfidence(group.extraCycles),
      intervention: "CHANGE_REQUEST",
      projectId: group.project.id,
      clientId: group.project.clientId,
      currency: null,
      proposedAction: {
        type: COMMERCIAL_INTERVENTION_KIND,
        intervention: "CHANGE_REQUEST",
        subjectId: group.project.id,
        currency: null,
        observedValue: String(group.extraCycles),
      },
      evidence: {
        type: "CHANGE_REQUEST",
        formulaVersion: COMMERCIAL_INTERVENTION_FORMULA_VERSION,
        window,
        thresholds: { minExtraCycles: CHANGE_REQUEST_MIN_EXTRA_CYCLES },
        projectId: group.project.id,
        projectName: group.project.name,
        extraCycles: group.extraCycles,
        repeatedPrs: group.repeatedPrs,
        reworkCommits: group.reworkCommits,
        reworkUnknownPrs: group.reworkUnknownPrs,
      },
    });
  }

  // DELIVERY_INTERVENTION — distinct rework signals attributed through linked PR repos.
  if (input.includeAgents) {
    type SignalGroup = {
      project: InterventionProjectInput;
      signals: Map<string, AgentRunSignalKind>;
    };
    const signalGroups = new Map<string, SignalGroup>();
    for (const signal of input.reworkSignals) {
      const createdAt = signal.createdAt.getTime();
      if (createdAt < fromDay.getTime() || createdAt >= endExclusive.getTime()) {
        continue;
      }
      const attributed = new Map<string, InterventionProjectInput>();
      for (const repository of signal.repositories) {
        const project = mappedBillableProject(input.mappings, repository, projects);
        if (project) attributed.set(project.id, project);
      }
      for (const project of attributed.values()) {
        const group = signalGroups.get(project.id) ?? {
          project,
          signals: new Map<string, AgentRunSignalKind>(),
        };
        group.signals.set(`${signal.kind}\n${signal.url}`, signal.kind);
        signalGroups.set(project.id, group);
      }
    }
    for (const group of signalGroups.values()) {
      const distinctSignals = group.signals.size;
      if (distinctSignals < DELIVERY_MIN_SIGNALS) continue;
      const kinds = [...group.signals.values()];
      const revertSignals = kinds.filter((kind) => kind === "REVERT").length;
      const defectSignals = kinds.filter((kind) => kind === "DEFECT").length;
      const rollbackSignals = kinds.filter((kind) => kind === "ROLLBACK").length;
      add({
        subjectKey: `DELIVERY_INTERVENTION|${group.project.id}`,
        confidence: severityConfidence(distinctSignals),
        intervention: "DELIVERY_INTERVENTION",
        projectId: group.project.id,
        clientId: group.project.clientId,
        currency: null,
        proposedAction: {
          type: COMMERCIAL_INTERVENTION_KIND,
          intervention: "DELIVERY_INTERVENTION",
          subjectId: group.project.id,
          currency: null,
          observedValue: String(distinctSignals),
        },
        evidence: {
          type: "DELIVERY_INTERVENTION",
          formulaVersion: COMMERCIAL_INTERVENTION_FORMULA_VERSION,
          window,
          thresholds: { minDistinctSignals: DELIVERY_MIN_SIGNALS },
          projectId: group.project.id,
          projectName: group.project.name,
          distinctSignals,
          revertSignals,
          defectSignals,
          rollbackSignals,
        },
      });
    }
  }

  const typeOrder = new Map(INTERVENTION_TYPES.map((type, index) => [type, index]));
  recommendations.sort((left, right) => {
    const byType =
      (typeOrder.get(left.intervention) ?? 0) - (typeOrder.get(right.intervention) ?? 0);
    if (byType !== 0) return byType;
    const leftKey = `${left.subjectKey}`;
    const rightKey = `${right.subjectKey}`;
    return leftKey.localeCompare(rightKey);
  });

  return { recommendations, window };
}

/**
 * Generates the draft created by accepting a recommendation. Server-side only:
 * wording is neutral, cites the window/thresholds, never contains an internal rate,
 * and never claims an automatic send.
 */
export function buildInterventionDraft(
  recommendation: InterventionRecommendation,
): InterventionDraftContent {
  const evidence = recommendation.evidence;
  const suffix = "Brouillon à relire avant tout envoi manuel ; aucun envoi automatique.";

  switch (evidence.type) {
    case "SCOPE_REVIEW":
      return {
        kind: "NOTE",
        title: `Note — revue de périmètre — ${evidence.projectName}`,
        body: [
          `Contexte : pour le projet ${evidence.projectName}, la marge de contribution de la période du ${evidence.window.from} au ${evidence.window.to} est inférieure au seuil interne de ${evidence.thresholds.marginPercent} % (${evidence.revenueDocuments} facture(s) reconnue(s), ${evidence.costEntries} entrée(s) de coût direct).`,
          "Action proposée : relire le périmètre et les coûts directs du projet avant toute modification contractuelle.",
          suffix,
        ].join("\n"),
        projectId: evidence.projectId,
        clientId: recommendation.clientId,
        currency: evidence.currency,
      };
    case "RATE_REVIEW":
      return {
        kind: "NOTE",
        title: `Note — revue de tarif — ${evidence.clientName}`,
        body: [
          `Contexte : le tarif horaire applicable à ${evidence.clientName} pour ${evidence.monthKey} est inférieur au coût interne chargé de la même devise ; l'écart est documenté dans la revue interne.`,
          `Action proposée : réexaminer les conditions tarifaires de ce client à partir de ${evidence.monthKey}.`,
          suffix,
        ].join("\n"),
        projectId: null,
        clientId: evidence.clientId,
        currency: evidence.currency,
      };
    case "BILLING_ACTION": {
      const currency = assertCurrency(evidence.currency);
      const outstanding = formatMoney(
        money(new Decimal(evidence.totalOutstanding), currency),
      );
      return {
        kind: "NOTE",
        title: `Note — action de facturation — ${evidence.projectName}`,
        body: [
          `Contexte : ${evidence.overdueInvoiceCount} facture(s) échue(s) depuis au moins ${evidence.thresholds.overdueMinDays} jours au ${evidence.asOf}, solde restant ${outstanding}, retard maximal ${evidence.maxOverdueDays} jours.`,
          "Action proposée : préparer une relance de facturation pour ce projet.",
          suffix,
        ].join("\n"),
        projectId: evidence.projectId,
        clientId: evidence.clientId,
        currency: evidence.currency,
      };
    }
    case "CHANGE_REQUEST":
      return {
        kind: "CHANGE_REQUEST",
        title: `Demande de modification — ${evidence.projectName}`,
        body: [
          `Contexte : ${evidence.extraCycles} cycle(s) de revue supplémentaires sur ${evidence.repeatedPrs} pull request(s) entre le ${evidence.window.from} et le ${evidence.window.to} (${evidence.reworkCommits} commit(s) de reprise après la première revue, seuil de ${evidence.thresholds.minExtraCycles} cycles supplémentaires).`,
          "Action proposée : préparer une demande de modification ou un avenant de périmètre pour ce projet.",
          suffix,
        ].join("\n"),
        projectId: evidence.projectId,
        clientId: recommendation.clientId,
        currency: null,
      };
    case "DELIVERY_INTERVENTION":
      return {
        kind: "NOTE",
        title: `Note — revue de livraison — ${evidence.projectName}`,
        body: [
          `Contexte : ${evidence.distinctSignals} signal(aux) distinct(s) de reprise associés à ce projet entre le ${evidence.window.from} et le ${evidence.window.to} (${evidence.revertSignals} revert(s), ${evidence.defectSignals} défaut(s), ${evidence.rollbackSignals} rollback(s), seuil de ${evidence.thresholds.minDistinctSignals} signaux distincts).`,
          "Action proposée : planifier une revue de livraison pour ce projet.",
          suffix,
        ].join("\n"),
        projectId: evidence.projectId,
        clientId: recommendation.clientId,
        currency: null,
      };
  }
}

const amountText = z.string();

const actionSchema = z.object({
  type: z.literal(COMMERCIAL_INTERVENTION_KIND),
  intervention: z.enum(INTERVENTION_TYPES),
  subjectId: z.string().min(1),
  currency: z.enum(SUPPORTED_CURRENCIES).nullable(),
  observedValue: z.string().min(1),
});

export function parseInterventionAction(value: unknown): InterventionAction | null {
  const parsed = actionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const windowSchema = z.object({
  from: z.string(),
  to: z.string(),
  days: z.number().int(),
});

const scopeSchema = z.object({
  type: z.literal("SCOPE_REVIEW"),
  formulaVersion: z.number().int(),
  window: windowSchema,
  thresholds: z.object({ marginPercent: z.string() }),
  projectId: z.string().min(1),
  projectName: z.string(),
  currency: z.enum(SUPPORTED_CURRENCIES),
  revenue: amountText,
  directCost: amountText,
  contributionMargin: amountText,
  marginPercent: amountText,
  revenueDocuments: z.number().int(),
  costEntries: z.number().int(),
});

const rateSchema = z.object({
  type: z.literal("RATE_REVIEW"),
  formulaVersion: z.number().int(),
  window: windowSchema,
  thresholds: z.object({ rule: z.literal("STRICTLY_BELOW_INTERNAL") }),
  clientId: z.string().min(1),
  clientName: z.string(),
  monthKey: z.string(),
  currency: z.enum(SUPPORTED_CURRENCIES),
  billingRate: amountText,
  internalCostRate: amountText,
  difference: amountText,
  belowPercent: amountText,
});

const billingSchema = z.object({
  type: z.literal("BILLING_ACTION"),
  formulaVersion: z.number().int(),
  window: windowSchema,
  thresholds: z.object({ overdueMinDays: z.number().int() }),
  projectId: z.string().min(1),
  projectName: z.string(),
  clientId: z.string().nullable(),
  clientName: z.string().nullable(),
  currency: z.enum(SUPPORTED_CURRENCIES),
  overdueInvoiceCount: z.number().int(),
  totalOutstanding: amountText,
  maxOverdueDays: z.number().int(),
  asOf: z.string(),
});

const changeSchema = z.object({
  type: z.literal("CHANGE_REQUEST"),
  formulaVersion: z.number().int(),
  window: windowSchema,
  thresholds: z.object({ minExtraCycles: z.number().int() }),
  projectId: z.string().min(1),
  projectName: z.string(),
  extraCycles: z.number().int(),
  repeatedPrs: z.number().int(),
  reworkCommits: z.number().int(),
  reworkUnknownPrs: z.number().int(),
});

const deliverySchema = z.object({
  type: z.literal("DELIVERY_INTERVENTION"),
  formulaVersion: z.number().int(),
  window: windowSchema,
  thresholds: z.object({ minDistinctSignals: z.number().int() }),
  projectId: z.string().min(1),
  projectName: z.string(),
  distinctSignals: z.number().int(),
  revertSignals: z.number().int(),
  defectSignals: z.number().int(),
  rollbackSignals: z.number().int(),
});

const evidenceSchema = z.discriminatedUnion("type", [
  scopeSchema,
  rateSchema,
  billingSchema,
  changeSchema,
  deliverySchema,
]);

export function parseInterventionEvidence(
  value: unknown,
): InterventionEvidence | null {
  const parsed = evidenceSchema.safeParse(value);
  return parsed.success ? (parsed.data as InterventionEvidence) : null;
}

const previousStateSchema = z.object({ createdDraftId: z.string().min(1) });

export type InterventionPreviousState = { createdDraftId: string };

export function parseInterventionPreviousState(
  value: unknown,
): InterventionPreviousState | null {
  const parsed = previousStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
