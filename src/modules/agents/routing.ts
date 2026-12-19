import Decimal from "decimal.js";
import { z } from "zod";
import { assertCurrency, SUPPORTED_CURRENCIES, type Currency } from "@/lib/money";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import type { AgentRunResult } from "./run";
import {
  AGENT_TASK_TYPES,
  type AgentRunOutcome,
  type AgentTaskType,
} from "./taxonomy";

/**
 * Model-routing opportunities (M17-03). Pure, no I/O and no clock.
 *
 * Compares equivalent task classes across the primary models of agent versions:
 *
 * - **attribution**: a run is attributed to its version's declared primary
 *   `(provider, model)`; runs actually served by a fallback are attributed to primary
 *   because runs do not record the serving model (documented limitation);
 * - **grouping**: all agents and versions using the same model in the same task class
 *   are pooled; `UNKNOWN` task classes are excluded; currencies are never converted;
 * - **acceptance**: `ACCEPTED` over runs whose outcome is not `UNKNOWN` (`PARTIAL` is
 *   not accepted), as in M13-05;
 * - **cost per success**: per currency, the median of each successful run's summed
 *   linked cost entries (`result = SUCCEEDED`; a success with no cost in that currency
 *   is excluded, never counted as zero);
 * - **adequate samples**: both the current and the candidate model need at least
 *   `ROUTING_MIN_SAMPLE` runs with a known outcome AND at least that many successful
 *   runs with a known cost in the same currency; otherwise nothing is emitted;
 * - **comparable acceptance**: the candidate's acceptance rate must be at least the
 *   current one minus `ROUTING_ACCEPTANCE_TOLERANCE_POINTS` percentage points (exact
 *   integer arithmetic, boundary inclusive);
 * - **meaningful saving**: the candidate's median cost per success must be at least
 *   `ROUTING_MIN_SAVING_PERCENT` % lower than the current one (exact Decimal,
 *   boundary inclusive; baseline strictly positive);
 * - **pairing**: for each eligible model, the cheapest eligible model that is cheaper
 *   enough and keeps comparable acceptance is proposed; ties break by provider/model.
 *   No automatic routing change is made — accepting only records the decision;
 * - **outcome**: once enough runs of the proposed model in that task class are
 *   ingested at or after the acceptance instant (same sample thresholds), the observed
 *   acceptance and cost per success are compared with the stored baseline and recorded
 *   once as `CONFIRMED` or `NOT_CONFIRMED`. This is an observation, not causality.
 */

export const MODEL_ROUTING_KIND = "MODEL_ROUTING";
export const MODEL_ROUTING_FORMULA_VERSION = 1;
export const ROUTING_MIN_SAMPLE = 5;
export const ROUTING_ACCEPTANCE_TOLERANCE_POINTS = 5;
export const ROUTING_MIN_SAVING_PERCENT = 10;

export const ROUTING_OUTCOMES = ["CONFIRMED", "NOT_CONFIRMED"] as const;
export type RoutingOutcomeCode = (typeof ROUTING_OUTCOMES)[number];

export function isRoutingOutcome(value: unknown): value is RoutingOutcomeCode {
  return (
    typeof value === "string" &&
    (ROUTING_OUTCOMES as readonly string[]).includes(value)
  );
}

export type ModelIdentity = { provider: string; model: string };

export function modelLabel(identity: ModelIdentity): string {
  return `${identity.provider}/${identity.model}`;
}

export type RoutingRunCost = { amount: Decimal.Value; currency: string };

export type RoutingRunInput = {
  runId: string;
  taskType: AgentTaskType;
  result: AgentRunResult | null;
  outcome: AgentRunOutcome;
  createdAt: Date;
  provider: string;
  model: string;
  agentId: string;
  agentName: string;
  version: number;
  costs: readonly RoutingRunCost[];
};

export type ModelComparisonSide = {
  provider: string;
  model: string;
  /** `agentName vN` labels of the versions whose runs were pooled, sorted. */
  agentVersions: string[];
  runs: number;
  knownOutcomes: number;
  accepted: number;
  /** Acceptance percentage (one decimal) as a plain string. */
  acceptancePercent: string;
  costSamples: number;
  costPerSuccess: string;
};

export type ModelRoutingEvidence = {
  formulaVersion: number;
  thresholds: {
    minSample: number;
    acceptanceTolerancePoints: number;
    minSavingPercent: number;
  };
  modelAttribution: "PRIMARY";
  taskType: AgentTaskType;
  currency: Currency;
  from: ModelComparisonSide;
  to: ModelComparisonSide;
  /** Candidate acceptance minus current acceptance, in percentage points. */
  acceptanceDeltaPoints: string;
  savingAmount: string;
  savingPercent: string;
};

export type ModelRoutingAction = {
  type: typeof MODEL_ROUTING_KIND;
  taskType: AgentTaskType;
  from: ModelIdentity;
  to: ModelIdentity;
  currency: Currency;
  fromCostPerSuccess: string;
  toCostPerSuccess: string;
};

export type ModelRoutingRecommendation = {
  kind: typeof MODEL_ROUTING_KIND;
  subjectKey: string;
  periodKey: string;
  formulaVersion: number;
  confidence: RecommendationConfidence;
  taskType: AgentTaskType;
  currency: Currency;
  from: ModelIdentity;
  to: ModelIdentity;
  proposedAction: ModelRoutingAction;
  evidence: ModelRoutingEvidence;
};

export type ModelRoutingRecommendationSet = {
  recommendations: ModelRoutingRecommendation[];
  /** Task-class model groups with some runs but below an adequacy threshold. */
  insufficientModels: number;
};

export type RoutingOutcomeEvidence = {
  taskType: AgentTaskType;
  currency: Currency;
  target: ModelIdentity;
  knownOutcomes: number;
  accepted: number;
  acceptancePercent: string;
  costSamples: number;
  costPerSuccess: string;
  baselineAcceptancePercent: string;
  baselineCostPerSuccess: string;
  acceptanceDeltaPoints: string;
  savingPercent: string;
};

export type RoutingOutcome = {
  code: RoutingOutcomeCode;
  evidence: RoutingOutcomeEvidence;
};

const TASK_ORDER = new Map(AGENT_TASK_TYPES.map((taskType, index) => [taskType, index]));
const DIMENSION_SEPARATOR = "\u0000";

function round2(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function percentString(accepted: number, known: number): string {
  return new Decimal(accepted)
    .dividedBy(known)
    .times(100)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    .toFixed(1);
}

function medianDecimal(values: readonly Decimal[]): Decimal {
  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : sorted[middle - 1].plus(sorted[middle]).dividedBy(2);
}

/** Exact integer check: candidateRate >= currentRate - tolerancePoints / 100. */
export function hasComparableAcceptance(input: {
  currentAccepted: number;
  currentKnown: number;
  candidateAccepted: number;
  candidateKnown: number;
  tolerancePoints?: number;
}): boolean {
  const tolerance = input.tolerancePoints ?? ROUTING_ACCEPTANCE_TOLERANCE_POINTS;
  return (
    100 *
      (input.candidateAccepted * input.currentKnown -
        input.currentAccepted * input.candidateKnown) >=
    -tolerance * input.candidateKnown * input.currentKnown
  );
}

/** Exact Decimal check: candidateCost is at least `minSavingPercent` % below currentCost. */
export function hasMeaningfulSaving(input: {
  currentCost: Decimal;
  candidateCost: Decimal;
  minSavingPercent?: number;
}): boolean {
  const percent = input.minSavingPercent ?? ROUTING_MIN_SAVING_PERCENT;
  if (!input.currentCost.greaterThan(0)) {
    return false;
  }
  return input.currentCost
    .minus(input.candidateCost)
    .times(100)
    .greaterThanOrEqualTo(input.currentCost.times(percent));
}

function routingConfidence(minSample: number): RecommendationConfidence {
  if (minSample < 10) {
    return "LOW";
  }
  return minSample < 20 ? "MEDIUM" : "HIGH";
}

function costTotalsByCurrency(run: RoutingRunInput): Map<Currency, Decimal> {
  const totals = new Map<Currency, Decimal>();
  for (const cost of run.costs) {
    const currency = assertCurrency(cost.currency);
    const current = totals.get(currency) ?? new Decimal(0);
    totals.set(currency, current.plus(new Decimal(cost.amount.toString())));
  }
  return totals;
}

type ModelStats = {
  taskType: AgentTaskType;
  provider: string;
  model: string;
  agentVersions: Set<string>;
  runs: number;
  knownOutcomes: number;
  accepted: number;
  costsByCurrency: Map<Currency, Decimal[]>;
};

type EligibleEntry = {
  stats: ModelStats;
  currency: Currency;
  costSamples: number;
  costMedian: Decimal;
};

function sideOf(
  stats: ModelStats,
  costs: readonly Decimal[],
  costMedian: Decimal,
): ModelComparisonSide {
  return {
    provider: stats.provider,
    model: stats.model,
    agentVersions: [...stats.agentVersions].sort((left, right) =>
      left.localeCompare(right, "fr"),
    ),
    runs: stats.runs,
    knownOutcomes: stats.knownOutcomes,
    accepted: stats.accepted,
    acceptancePercent: percentString(stats.accepted, stats.knownOutcomes),
    costSamples: costs.length,
    costPerSuccess: costMedian.toFixed(2),
  };
}

export function buildModelRoutingRecommendations(input: {
  /** `YYYY-MM`, identity period of the proposal (the current month). */
  periodKey: string;
  runs: readonly RoutingRunInput[];
  /** Subject keys hidden by a current decision. */
  decidedKeys?: ReadonlySet<string>;
}): ModelRoutingRecommendationSet {
  const decidedKeys = input.decidedKeys ?? new Set<string>();
  const groups = new Map<string, ModelStats>();

  for (const run of input.runs) {
    if (run.taskType === "UNKNOWN") {
      continue;
    }
    const key = `${run.taskType}${DIMENSION_SEPARATOR}${run.provider}${DIMENSION_SEPARATOR}${run.model}`;
    let stats = groups.get(key);
    if (!stats) {
      stats = {
        taskType: run.taskType,
        provider: run.provider,
        model: run.model,
        agentVersions: new Set<string>(),
        runs: 0,
        knownOutcomes: 0,
        accepted: 0,
        costsByCurrency: new Map<Currency, Decimal[]>(),
      };
      groups.set(key, stats);
    }

    stats.runs += 1;
    stats.agentVersions.add(`${run.agentName} v${run.version}`);
    if (run.outcome !== "UNKNOWN") {
      stats.knownOutcomes += 1;
      if (run.outcome === "ACCEPTED") {
        stats.accepted += 1;
      }
    }

    if (run.result === "SUCCEEDED") {
      for (const [currency, total] of costTotalsByCurrency(run)) {
        const values = stats.costsByCurrency.get(currency) ?? [];
        values.push(total);
        stats.costsByCurrency.set(currency, values);
      }
    }
  }

  const eligible: EligibleEntry[] = [];
  let insufficientModels = 0;

  for (const stats of groups.values()) {
    const hasOutcomeSample = stats.knownOutcomes >= ROUTING_MIN_SAMPLE;
    let eligibleCurrency = false;
    if (hasOutcomeSample) {
      for (const [currency, costs] of stats.costsByCurrency) {
        if (costs.length < ROUTING_MIN_SAMPLE) {
          continue;
        }
        eligibleCurrency = true;
        eligible.push({
          stats,
          currency,
          costSamples: costs.length,
          costMedian: round2(medianDecimal(costs)),
        });
      }
    }
    if (!eligibleCurrency) {
      insufficientModels += 1;
    }
  }

  const recommendations: ModelRoutingRecommendation[] = [];
  const taskCurrencyGroups = new Map<string, EligibleEntry[]>();
  for (const entry of eligible) {
    const key = `${entry.stats.taskType}${DIMENSION_SEPARATOR}${entry.currency}`;
    const list = taskCurrencyGroups.get(key) ?? [];
    list.push(entry);
    taskCurrencyGroups.set(key, list);
  }

  for (const entries of taskCurrencyGroups.values()) {
    for (const current of entries) {
      if (!current.costMedian.greaterThan(0)) {
        continue;
      }
      const candidates = entries
        .filter(
          (candidate) =>
            modelLabel({ provider: candidate.stats.provider, model: candidate.stats.model }) !==
              modelLabel({ provider: current.stats.provider, model: current.stats.model }) &&
            hasMeaningfulSaving({
              currentCost: current.costMedian,
              candidateCost: candidate.costMedian,
            }) &&
            hasComparableAcceptance({
              currentAccepted: current.stats.accepted,
              currentKnown: current.stats.knownOutcomes,
              candidateAccepted: candidate.stats.accepted,
              candidateKnown: candidate.stats.knownOutcomes,
            }),
        )
        .sort(
          (left, right) =>
            left.costMedian.comparedTo(right.costMedian) ||
            modelLabel({ provider: left.stats.provider, model: left.stats.model }).localeCompare(
              modelLabel({ provider: right.stats.provider, model: right.stats.model }),
            ),
        );
      const target = candidates[0];
      if (!target) {
        continue;
      }

      const from = { provider: current.stats.provider, model: current.stats.model };
      const to = { provider: target.stats.provider, model: target.stats.model };
      const subjectKey = `${current.stats.taskType}|${current.currency}|${modelLabel(from)}|${modelLabel(to)}`;
      if (decidedKeys.has(subjectKey)) {
        continue;
      }

      const currentStats = current.stats;
      const targetStats = target.stats;
      const currentCosts = currentStats.costsByCurrency.get(current.currency) ?? [];
      const targetCosts = targetStats.costsByCurrency.get(target.currency) ?? [];
      const savingAmount = round2(current.costMedian.minus(target.costMedian));
      const savingPercent = current.costMedian.isZero()
        ? new Decimal(0)
        : current.costMedian
            .minus(target.costMedian)
            .dividedBy(current.costMedian)
            .times(100)
            .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
      const acceptanceDelta = new Decimal(targetStats.accepted)
        .dividedBy(targetStats.knownOutcomes)
        .minus(new Decimal(currentStats.accepted).dividedBy(currentStats.knownOutcomes))
        .times(100)
        .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
      const minSample = Math.min(
        currentStats.knownOutcomes,
        targetStats.knownOutcomes,
        currentCosts.length,
        targetCosts.length,
      );

      recommendations.push({
        kind: MODEL_ROUTING_KIND,
        subjectKey,
        periodKey: input.periodKey,
        formulaVersion: MODEL_ROUTING_FORMULA_VERSION,
        confidence: routingConfidence(minSample),
        taskType: currentStats.taskType,
        currency: current.currency,
        from,
        to,
        proposedAction: {
          type: MODEL_ROUTING_KIND,
          taskType: currentStats.taskType,
          from,
          to,
          currency: current.currency,
          fromCostPerSuccess: current.costMedian.toFixed(2),
          toCostPerSuccess: target.costMedian.toFixed(2),
        },
        evidence: {
          formulaVersion: MODEL_ROUTING_FORMULA_VERSION,
          thresholds: {
            minSample: ROUTING_MIN_SAMPLE,
            acceptanceTolerancePoints: ROUTING_ACCEPTANCE_TOLERANCE_POINTS,
            minSavingPercent: ROUTING_MIN_SAVING_PERCENT,
          },
          modelAttribution: "PRIMARY",
          taskType: currentStats.taskType,
          currency: current.currency,
          from: sideOf(currentStats, currentCosts, current.costMedian),
          to: sideOf(targetStats, targetCosts, target.costMedian),
          acceptanceDeltaPoints: acceptanceDelta.toFixed(1),
          savingAmount: savingAmount.toFixed(2),
          savingPercent: savingPercent.toFixed(1),
        },
      });
    }
  }

  recommendations.sort(
    (left, right) =>
      (TASK_ORDER.get(left.taskType) ?? 0) - (TASK_ORDER.get(right.taskType) ?? 0) ||
      left.currency.localeCompare(right.currency) ||
      modelLabel(left.from).localeCompare(modelLabel(right.from)) ||
      modelLabel(left.to).localeCompare(modelLabel(right.to)),
  );

  return { recommendations, insufficientModels };
}

/**
 * Observes post-acceptance runs of the proposed model (M17-03). Returns `null` while
 * either sample is below the adequacy threshold; never accuses on a short sample.
 */
export function evaluateRoutingOutcome(input: {
  baseline: ModelRoutingEvidence;
  runs: readonly RoutingRunInput[];
  decidedAt: Date;
}): RoutingOutcome | null {
  const { baseline } = input;
  const target = { provider: baseline.to.provider, model: baseline.to.model };
  const postRuns = input.runs.filter(
    (run) =>
      run.createdAt.getTime() >= input.decidedAt.getTime() &&
      run.taskType === baseline.taskType &&
      run.provider === target.provider &&
      run.model === target.model,
  );

  let knownOutcomes = 0;
  let accepted = 0;
  const costs: Decimal[] = [];
  for (const run of postRuns) {
    if (run.outcome !== "UNKNOWN") {
      knownOutcomes += 1;
      if (run.outcome === "ACCEPTED") {
        accepted += 1;
      }
    }
    if (run.result === "SUCCEEDED") {
      const total = costTotalsByCurrency(run).get(baseline.currency);
      if (total !== undefined) {
        costs.push(total);
      }
    }
  }

  if (knownOutcomes < ROUTING_MIN_SAMPLE || costs.length < ROUTING_MIN_SAMPLE) {
    return null;
  }

  const observedCost = round2(medianDecimal(costs));
  const baselineCost = new Decimal(baseline.from.costPerSuccess);
  const acceptable = hasComparableAcceptance({
    currentAccepted: baseline.from.accepted,
    currentKnown: baseline.from.knownOutcomes,
    candidateAccepted: accepted,
    candidateKnown: knownOutcomes,
  });
  const saving = hasMeaningfulSaving({
    currentCost: baselineCost,
    candidateCost: observedCost,
  });
  const acceptanceDelta = new Decimal(accepted)
    .dividedBy(knownOutcomes)
    .minus(new Decimal(baseline.from.accepted).dividedBy(baseline.from.knownOutcomes))
    .times(100)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  const savingPercent = baselineCost.greaterThan(0)
    ? baselineCost
        .minus(observedCost)
        .dividedBy(baselineCost)
        .times(100)
        .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
        .toFixed(1)
    : "0.0";

  return {
    code: acceptable && saving ? "CONFIRMED" : "NOT_CONFIRMED",
    evidence: {
      taskType: baseline.taskType,
      currency: baseline.currency,
      target,
      knownOutcomes,
      accepted,
      acceptancePercent: percentString(accepted, knownOutcomes),
      costSamples: costs.length,
      costPerSuccess: observedCost.toFixed(2),
      baselineAcceptancePercent: baseline.from.acceptancePercent,
      baselineCostPerSuccess: baseline.from.costPerSuccess,
      acceptanceDeltaPoints: acceptanceDelta.toFixed(1),
      savingPercent,
    },
  };
}

const modelRefSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});

const amountText = /^-?\d+\.\d{2}$/;

const actionSchema = z.object({
  type: z.literal(MODEL_ROUTING_KIND),
  taskType: z.enum(AGENT_TASK_TYPES),
  from: modelRefSchema,
  to: modelRefSchema,
  currency: z.enum(SUPPORTED_CURRENCIES),
  fromCostPerSuccess: z.string().regex(amountText),
  toCostPerSuccess: z.string().regex(amountText),
});

export function parseModelRoutingAction(value: unknown): ModelRoutingAction | null {
  const parsed = actionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const sideSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  agentVersions: z.array(z.string()),
  runs: z.number().int(),
  knownOutcomes: z.number().int(),
  accepted: z.number().int(),
  acceptancePercent: z.string(),
  costSamples: z.number().int(),
  costPerSuccess: z.string(),
});

const evidenceSchema = z.object({
  formulaVersion: z.number().int(),
  thresholds: z.object({
    minSample: z.number().int(),
    acceptanceTolerancePoints: z.number().int(),
    minSavingPercent: z.number().int(),
  }),
  modelAttribution: z.literal("PRIMARY"),
  taskType: z.enum(AGENT_TASK_TYPES),
  currency: z.enum(SUPPORTED_CURRENCIES),
  from: sideSchema,
  to: sideSchema,
  acceptanceDeltaPoints: z.string(),
  savingAmount: z.string(),
  savingPercent: z.string(),
});

export function parseModelRoutingEvidence(
  value: unknown,
): ModelRoutingEvidence | null {
  const parsed = evidenceSchema.safeParse(value);
  return parsed.success ? (parsed.data as ModelRoutingEvidence) : null;
}

const outcomeEvidenceSchema = z.object({
  taskType: z.enum(AGENT_TASK_TYPES),
  currency: z.enum(SUPPORTED_CURRENCIES),
  target: modelRefSchema,
  knownOutcomes: z.number().int(),
  accepted: z.number().int(),
  acceptancePercent: z.string(),
  costSamples: z.number().int(),
  costPerSuccess: z.string(),
  baselineAcceptancePercent: z.string(),
  baselineCostPerSuccess: z.string(),
  acceptanceDeltaPoints: z.string(),
  savingPercent: z.string(),
});

export function parseRoutingOutcomeEvidence(
  value: unknown,
): RoutingOutcomeEvidence | null {
  const parsed = outcomeEvidenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
