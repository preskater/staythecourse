import Decimal from "decimal.js";
import { z } from "zod";
import { toDateOnlyString } from "@/lib/dates";
import { amount, currencyCode, requiredDate } from "@/lib/validation";
import { allocateCents, fromCents, toCents } from "@/modules/ai-costs/allocation";
import {
  periodCost,
  renewalsBetween,
  type AiSubscription,
} from "@/modules/ai-costs/subscriptions";
import {
  upcomingBusinessExpenses,
  type BusinessExpenseRecord,
} from "@/modules/micro-business/expenses";
import {
  attributeCostEntry,
  calculateProfitability,
  type CostEntryInput,
  type RevenueDocumentInput,
} from "./rules";

/**
 * Forecast at completion (M15-02): one pure, deterministic calculation, no I/O, no
 * clock. It reuses the profitability rules v1 for the observed part and carries its
 * own version, so a figure computed yesterday stays explainable.
 *
 * Rules v1, per project and currency, never converted, as of a calendar day:
 *
 * - **Actual to date (observed)**: direct cost attributed to the project by
 *   profitability rules v1 (allocations first, remainder to the entry's project) over
 *   the whole ledger up to the day. Allocated overhead stays outside the EAC.
 * - **Remaining (estimated)**:
 *   - project end date missing -> insufficient, never zero;
 *   - project end date reached -> complete, 0 remaining;
 *   - else the latest manual estimate for the project and currency dated on or before
 *     the day;
 *   - else a burn projection: direct cost of the last 90 days (the day included)
 *     divided by 90, times the remaining days through the end date, rounded half-up
 *     once to the cent, when at least 14 days carry attributed cost; otherwise
 *     insufficient, never zero.
 * - **Recurring (estimated)**: subscription renewals and recurring business expense
 *   occurrences strictly after the day and up to the project end date. Each
 *   occurrence is spread with the largest-remainder method over the projects that
 *   have positive recognised revenue in that currency to date and whose end date
 *   covers the occurrence; with none it stays unallocated. Recurring costs are
 *   computed up to a 10-year horizon and past it the result is flagged truncated.
 * - **Computed total** = actual to date + remaining + recurring; `null` when the
 *   remaining part is insufficient.
 * - **Override**: the latest non-revoked manual override dated on or before the day
 *   replaces the total; the computed total and every segment stay returned beside it.
 */

export const FORECAST_RULE_VERSIONS = ["v1"] as const;
export type ForecastRuleVersion = (typeof FORECAST_RULE_VERSIONS)[number];
export const CURRENT_FORECAST_RULE_VERSION: ForecastRuleVersion = "v1";

/** Days of recent cost the burn fallback averages over, the as-of day included. */
export const BURN_WINDOW_DAYS = 90;
/** Below this many days carrying attributed cost, the burn fallback is insufficient. */
export const MIN_BURN_DAYS_WITH_DATA = 14;
/** Recurring occurrences are generated up to ten years after the as-of day. */
export const MAX_FORECAST_HORIZON_DAYS = 3650;

/** The method text shown next to a forecast, per rule version. */
export const FORECAST_RULE_DESCRIPTIONS: Record<ForecastRuleVersion, Record<string, string>> = {
  v1: {
    actual:
      "Réalisé (observé) : coût direct du registre attribué au projet jusqu'au jour d'arrêté — répartitions d'abord, reste non réparti au projet de l'entrée (règles de rentabilité v1). Les frais généraux répartis restent hors coût final.",
    remainingEstimate:
      "Reste à faire (estimé) : dernier estimé manuel saisi pour le projet et la devise, daté au plus tard du jour d'arrêté.",
    remainingBurn:
      `Reste à faire (estimé) : sans estimé manuel, coût direct des ${BURN_WINDOW_DAYS} derniers jours ÷ ${BURN_WINDOW_DAYS} × jours restants jusqu'à la date de fin du projet, arrondi une fois au centime ; au moins ${MIN_BURN_DAYS_WITH_DATA} jours avec des coûts sont requis, sinon « données insuffisantes ».`,
    recurring:
      "Engagements récurrents (estimés) : renouvellements d'abonnements et charges récurrentes à venir jusqu'à la date de fin du projet, répartis au prorata du revenu reconnu à date des projets de la devise dont la date de fin couvre l'échéance ; le non réparti est affiché à part.",
    override:
      "Surcharge : la dernière surcharge non retirée remplace le total pour le projet et la devise ; le total calculé et ses segments restent affichés avec l'auteur et la justification.",
    total:
      "Total calculé = réalisé à date + reste à faire + engagements récurrents. Inconnu (jamais zéro) lorsqu'un segment indispensable manque ; une surcharge peut fournir un total.",
  },
};

export class UnknownForecastRuleVersionError extends Error {
  constructor(version: string) {
    super(`Unknown forecast rule version: ${version}`);
    this.name = "UnknownForecastRuleVersionError";
  }
}

export type ForecastProject = {
  id: string;
  name: string;
  currency: string;
  endDate: Date | null;
};

export type ForecastEstimateInput = {
  id: string;
  projectId: string;
  currency: string;
  amount: Decimal;
  rationale: string;
  recordedOn: Date;
  createdBy: string | null;
  createdAt: Date;
};

export type ForecastOverrideInput = ForecastEstimateInput & {
  revokedAt: Date | null;
  revokedBy: string | null;
};

export type ForecastSubscriptionInput = Pick<
  AiSubscription,
  "id" | "provider" | "plan" | "seats" | "seatPrice" | "currency" | "frequency" | "startDate" | "cancelledOn"
>;

export type ForecastInputs = {
  projects: readonly ForecastProject[];
  revenueDocuments: readonly RevenueDocumentInput[];
  costEntries: readonly CostEntryInput[];
  estimates: readonly ForecastEstimateInput[];
  overrides: readonly ForecastOverrideInput[];
  subscriptions: readonly ForecastSubscriptionInput[];
  businessExpenses: readonly BusinessExpenseRecord[];
};

export type RemainingSegment =
  | { state: "complete"; amount: Decimal }
  | { state: "estimate"; amount: Decimal; estimate: ForecastEstimateInput }
  | {
      state: "burn";
      amount: Decimal;
      daysWithData: number;
      dailyBurn: Decimal;
      remainingDays: number;
    }
  | { state: "insufficient"; amount: null; reason: "no-end-date" | "no-estimate-no-burn" };

export const REMAINING_STATE_LABELS: Record<RemainingSegment["state"], string> = {
  complete: "Terminé",
  estimate: "Estimé saisi",
  burn: "Projection au rythme récent",
  insufficient: "Données insuffisantes",
};

export type RecurringSegment = {
  subscriptions: Decimal;
  businessExpenses: Decimal;
  total: Decimal;
};

export type ProjectForecast = {
  projectId: string;
  /** `null` when the ledger or a record names a project the register does not know. */
  projectName: string | null;
  currency: string;
  asOf: Date;
  endDate: Date | null;
  actualToDate: Decimal;
  remaining: RemainingSegment;
  recurring: RecurringSegment;
  computedTotal: Decimal | null;
  override: ForecastOverrideInput | null;
  total: Decimal | null;
  /** True when `total` comes from the manual override rather than the computation. */
  overridden: boolean;
};

export type ForecastCurrencySummary = {
  currency: string;
  /** Recurring occurrences of the currency in the horizon. */
  total: Decimal;
  allocated: Decimal;
  unallocated: Decimal;
};

export type ForecastResult = {
  ruleVersion: ForecastRuleVersion;
  asOf: Date;
  projects: ProjectForecast[];
  currencies: ForecastCurrencySummary[];
  /** A project end date reaches past the 10-year horizon: recurring is partial. */
  truncated: boolean;
};

const DAY_MS = 86_400_000;
const ZERO = BigInt(0);
/** Lower bound of the "whole history" read (before any ledger date). */
const LIFETIME_START = new Date(Date.UTC(1970, 0, 1));

function keyOf(currency: string, projectId: string): string {
  return `${currency}\u0000${projectId}`;
}

function addDays(day: Date, days: number): Date {
  return new Date(day.getTime() + days * DAY_MS);
}

/** Whole calendar days from `from` to `to`, both at UTC midnight. */
function daysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}

/** Half-up integer division, symmetric for negative numerators. */
function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < ZERO;
  const absolute = negative ? -numerator : numerator;
  const quotient = absolute / denominator;
  const remainder = absolute % denominator;
  const rounded = remainder * BigInt(2) >= denominator ? quotient + BigInt(1) : quotient;
  return negative ? -rounded : rounded;
}

/** Latest record wins: recordedOn, then createdAt, then id (all deterministic). */
function isNewerRecord(
  candidate: { recordedOn: Date; createdAt: Date; id: string },
  current: { recordedOn: Date; createdAt: Date; id: string },
): boolean {
  if (candidate.recordedOn.getTime() !== current.recordedOn.getTime()) {
    return candidate.recordedOn > current.recordedOn;
  }
  if (candidate.createdAt.getTime() !== current.createdAt.getTime()) {
    return candidate.createdAt > current.createdAt;
  }
  return candidate.id < current.id;
}

function monthsBetween(from: Date, to: Date): number {
  return (
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 +
    (to.getUTCMonth() - from.getUTCMonth()) +
    1
  );
}

export function calculateForecast(
  inputs: ForecastInputs,
  asOf: Date,
  version: string = CURRENT_FORECAST_RULE_VERSION,
): ForecastResult {
  if (!(FORECAST_RULE_VERSIONS as readonly string[]).includes(version)) {
    throw new UnknownForecastRuleVersionError(version);
  }

  const revenueDocuments = inputs.revenueDocuments.map((document) => ({
    ...document,
    currency: document.currency.trim(),
  }));
  const costEntries = inputs.costEntries.map((entry) => ({
    ...entry,
    currency: entry.currency.trim(),
  }));

  const projectsById = new Map(inputs.projects.map((project) => [project.id, project]));

  // Observed and revenue parts: profitability rules v1 pinned, whole history up to asOf.
  const profitability = calculateProfitability(
    {
      projects: inputs.projects.map((project) => ({ id: project.id, name: project.name })),
      revenueDocuments,
      costEntries,
    },
    { from: LIFETIME_START, to: asOf },
    "v1",
  );
  const directByKey = new Map<string, bigint>();
  const revenueByKey = new Map<string, bigint>();
  for (const row of profitability.projects) {
    const key = keyOf(row.currency, row.projectId);
    directByKey.set(key, toCents(row.directCost));
    const revenue = toCents(row.revenue);
    if (revenue > ZERO) revenueByKey.set(key, revenue);
  }

  // Recent burn window: direct cost and days carrying attributed cost, per project/currency.
  const burnWindowStart = addDays(asOf, -(BURN_WINDOW_DAYS - 1));
  const burnByKey = new Map<string, { cents: bigint; days: Set<string> }>();
  for (const entry of costEntries) {
    if (entry.periodStart < burnWindowStart || entry.periodStart > asOf) continue;
    for (const [projectId, cents] of attributeCostEntry(entry)) {
      if (projectId === null) continue;
      const key = keyOf(entry.currency, projectId);
      const burn = burnByKey.get(key) ?? { cents: ZERO, days: new Set<string>() };
      burn.cents += cents;
      burn.days.add(toDateOnlyString(entry.periodStart));
      burnByKey.set(key, burn);
    }
  }

  const estimatesByKey = new Map<string, ForecastEstimateInput>();
  for (const estimate of inputs.estimates) {
    if (estimate.recordedOn > asOf) continue;
    const key = keyOf(estimate.currency.trim(), estimate.projectId);
    const current = estimatesByKey.get(key);
    if (!current || isNewerRecord(estimate, current)) estimatesByKey.set(key, estimate);
  }

  const overridesByKey = new Map<string, ForecastOverrideInput>();
  for (const override of inputs.overrides) {
    if (override.revokedAt !== null || override.recordedOn > asOf) continue;
    const key = keyOf(override.currency.trim(), override.projectId);
    const current = overridesByKey.get(key);
    if (!current || isNewerRecord(override, current)) overridesByKey.set(key, override);
  }

  // Recurring occurrences in the common horizon (asOf, min(max end date, 10 years)].
  const maxEnd = inputs.projects.reduce<Date | null>(
    (max, project) =>
      project.endDate !== null && project.endDate > asOf && (max === null || project.endDate > max)
        ? project.endDate
        : max,
    null,
  );
  const horizonEnd =
    maxEnd === null
      ? null
      : maxEnd > addDays(asOf, MAX_FORECAST_HORIZON_DAYS)
        ? addDays(asOf, MAX_FORECAST_HORIZON_DAYS)
        : maxEnd;
  const truncated = maxEnd !== null && horizonEnd !== null && maxEnd > horizonEnd;

  type Occurrence = {
    day: Date;
    currency: string;
    source: "subscription" | "expense";
    cents: bigint;
  };
  const occurrences: Occurrence[] = [];
  if (horizonEnd !== null) {
    for (const subscription of inputs.subscriptions) {
      const cents = toCents(periodCost(subscription));
      for (const day of renewalsBetween(subscription, asOf, horizonEnd)) {
        occurrences.push({ day, currency: subscription.currency.trim(), source: "subscription", cents });
      }
    }

    const firstDay = addDays(asOf, 1);
    if (horizonEnd >= firstDay) {
      const months = monthsBetween(firstDay, horizonEnd);
      for (const { expense, date } of upcomingBusinessExpenses(inputs.businessExpenses, firstDay, months)) {
        if (date > horizonEnd) continue;
        occurrences.push({
          day: date,
          currency: expense.currency.trim(),
          source: "expense",
          cents: toCents(expense.amount),
        });
      }
    }
  }

  // Spread each occurrence over eligible projects: positive revenue to date in the
  // currency and an end date covering the occurrence. Largest remainder, whole cents.
  const recurringByKey = new Map<string, { subscriptions: bigint; businessExpenses: bigint }>();
  const currencyRecurring = new Map<string, { total: bigint; allocated: bigint; unallocated: bigint }>();
  for (const occurrence of occurrences) {
    const summary = currencyRecurring.get(occurrence.currency) ?? {
      total: ZERO,
      allocated: ZERO,
      unallocated: ZERO,
    };
    summary.total += occurrence.cents;

    const eligible = inputs.projects
      .filter(
        (project) =>
          project.endDate !== null &&
          project.endDate >= occurrence.day &&
          (revenueByKey.get(keyOf(occurrence.currency, project.id)) ?? ZERO) > ZERO,
      )
      .sort((left, right) => left.id.localeCompare(right.id));

    if (eligible.length === 0) {
      summary.unallocated += occurrence.cents;
    } else {
      const shares = allocateCents(
        occurrence.cents,
        eligible.map((project) => revenueByKey.get(keyOf(occurrence.currency, project.id)) ?? ZERO),
      );
      eligible.forEach((project, index) => {
        const key = keyOf(occurrence.currency, project.id);
        const share = recurringByKey.get(key) ?? { subscriptions: ZERO, businessExpenses: ZERO };
        const cents = shares[index] ?? ZERO;
        if (occurrence.source === "subscription") share.subscriptions += cents;
        else share.businessExpenses += cents;
        recurringByKey.set(key, share);
      });
      summary.allocated += occurrence.cents;
    }

    currencyRecurring.set(occurrence.currency, summary);
  }

  const keys = new Set<string>([
    ...directByKey.keys(),
    ...revenueByKey.keys(),
    ...recurringByKey.keys(),
    ...estimatesByKey.keys(),
    ...overridesByKey.keys(),
  ]);

  const projects: ProjectForecast[] = [...keys]
    .map((key) => {
      const [currency, projectId] = key.split("\u0000");
      const project = projectsById.get(projectId) ?? null;
      const endDate = project?.endDate ?? null;

      const actualCents = directByKey.get(key) ?? ZERO;
      const recurringCents = recurringByKey.get(key) ?? { subscriptions: ZERO, businessExpenses: ZERO };
      const recurringTotalCents = recurringCents.subscriptions + recurringCents.businessExpenses;

      let remaining: RemainingSegment;
      if (endDate === null) {
        remaining = { state: "insufficient", amount: null, reason: "no-end-date" };
      } else if (endDate <= asOf) {
        remaining = { state: "complete", amount: fromCents(ZERO) };
      } else {
        const estimate = estimatesByKey.get(key);
        if (estimate) {
          remaining = { state: "estimate", amount: fromCents(toCents(estimate.amount)), estimate };
        } else {
          const burn = burnByKey.get(key);
          if (burn && burn.days.size >= MIN_BURN_DAYS_WITH_DATA) {
            const remainingDays = daysBetween(asOf, endDate);
            const amount = roundHalfUpDiv(
              burn.cents * BigInt(remainingDays),
              BigInt(BURN_WINDOW_DAYS),
            );
            remaining = {
              state: "burn",
              amount: fromCents(amount),
              daysWithData: burn.days.size,
              dailyBurn: fromCents(burn.cents).dividedBy(BURN_WINDOW_DAYS),
              remainingDays,
            };
          } else {
            remaining = { state: "insufficient", amount: null, reason: "no-estimate-no-burn" };
          }
        }
      }

      const computedCents =
        remaining.amount === null
          ? null
          : actualCents + toCents(remaining.amount) + recurringTotalCents;
      const override = overridesByKey.get(key) ?? null;
      const totalCents = override ? toCents(override.amount) : computedCents;

      return {
        projectId,
        projectName: project?.name ?? null,
        currency,
        asOf,
        endDate,
        actualToDate: fromCents(actualCents),
        remaining,
        recurring: {
          subscriptions: fromCents(recurringCents.subscriptions),
          businessExpenses: fromCents(recurringCents.businessExpenses),
          total: fromCents(recurringTotalCents),
        },
        computedTotal: computedCents === null ? null : fromCents(computedCents),
        override,
        total: totalCents === null ? null : fromCents(totalCents),
        overridden: override !== null,
      };
    })
    .sort(
      (left, right) =>
        left.currency.localeCompare(right.currency) ||
        (left.projectName ?? left.projectId).localeCompare(right.projectName ?? right.projectId) ||
        left.projectId.localeCompare(right.projectId),
    );

  const currencies: ForecastCurrencySummary[] = [...currencyRecurring.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, summary]) => ({
      currency,
      total: fromCents(summary.total),
      allocated: fromCents(summary.allocated),
      unallocated: fromCents(summary.unallocated),
    }));

  return {
    ruleVersion: version as ForecastRuleVersion,
    asOf,
    projects,
    currencies,
    truncated,
  };
}

/* Form and action contract, strings only like every other form of the app. */

export const forecastRecordInputSchema = z.object({
  projectId: z.string().trim().min(1, "Projet manquant."),
  currency: currencyCode,
  amount: amount.refine(
    (value) => value.greaterThanOrEqualTo(0),
    "Le montant ne peut pas être négatif.",
  ),
  rationale: z
    .string()
    .trim()
    .min(1, "La justification est requise.")
    .max(1000, "La justification est limitée à 1000 caractères."),
  recordedOn: requiredDate,
});

export type ForecastRecordFormValues = z.input<typeof forecastRecordInputSchema>;
export type ValidatedForecastRecord = z.output<typeof forecastRecordInputSchema>;
