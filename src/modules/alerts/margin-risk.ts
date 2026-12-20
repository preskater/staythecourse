import { parseMonthKey, toDateOnlyString } from "@/lib/dates";
import { evaluateAiCostAcceptance, evaluateGrowingRework } from "@/modules/agents/alerts";
import {
  readAcceptanceByMonth,
  readAiCostByMonth,
  readReworkSignalCounts,
} from "@/modules/agents/alerts.repository";
import {
  evaluateProjectBudgetOverrun,
  evaluateProjectMarginErosion,
  type ProjectBudgetOverrunInput,
  type ProjectMarginInput,
} from "@/modules/profitability/alerts";
import { calculateEstimateVariance } from "@/modules/profitability/economics";
import { calculateForecast } from "@/modules/profitability/forecast";
import {
  ForecastInputTooLargeError,
  hasForecastEstimates,
  readForecastInputs,
} from "@/modules/profitability/forecast.repository";
import {
  ProfitabilityInputTooLargeError,
  readProfitabilityInputs,
} from "@/modules/profitability/repository";
import { calculateProfitability } from "@/modules/profitability/rules";
import type { AlertCandidate, AlertKind, AlertRuleConfig } from "./domain";
import { readWorkspaceModules } from "./repository";

/**
 * Margin-risk alert evaluation (M15-06), wired into the alert engine pass.
 *
 * Each of the four rules is evaluated only when enabled and its module is active; a
 * read that hits its bound (or cannot be computed) marks the rule **unavailable** so
 * the engine leaves its existing episodes untouched instead of resolving them on
 * missing data. Months are calendar months of the workspace day (as-of day): the
 * current one runs from its first day through the as-of day (month-to-date also used
 * by the agent comparisons against the same elapsed days of the previous month).
 */

type RuleOutcome = { candidates: AlertCandidate[]; unavailable: boolean };

const quiet = (): RuleOutcome => ({ candidates: [], unavailable: false });
const unavailable = (): RuleOutcome => ({ candidates: [], unavailable: true });

function monthKeyOf(day: Date): string {
  return toDateOnlyString(day).slice(0, 7);
}

function shiftMonthKey(monthKey: string, delta: number): string {
  const { year, month } = parseMonthKey(monthKey);
  const index = year * 12 + (month - 1) + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

function isTooLarge(error: unknown): boolean {
  return (
    error instanceof ProfitabilityInputTooLargeError ||
    error instanceof ForecastInputTooLargeError
  );
}

async function budgetOverrunCandidates(
  workspaceId: string,
  asOf: Date,
  monthKey: string,
  rule: AlertRuleConfig,
): Promise<RuleOutcome> {
  if (!rule.enabled) return quiet();
  // Nothing can overrun an estimate when none exists: skip the full forecast read.
  if (!(await hasForecastEstimates(workspaceId))) return quiet();

  let inputs;
  try {
    inputs = await readForecastInputs(workspaceId, asOf);
  } catch (error) {
    if (isTooLarge(error)) return unavailable();
    throw error;
  }

  const forecast = calculateForecast(inputs, asOf);
  const projectNames = new Map(inputs.projects.map((project) => [project.id, project.name]));
  const projectIds = [...new Set(inputs.estimates.map((estimate) => estimate.projectId))].sort();
  const rows: ProjectBudgetOverrunInput[] = [];

  for (const projectId of projectIds) {
    const variance = calculateEstimateVariance(
      {
        projectId,
        estimates: inputs.estimates,
        costEntries: inputs.costEntries,
        forecast: forecast.projects,
      },
      asOf,
    );
    for (const row of variance) {
      const latest = row.rows.find((entry) => entry.latest);
      if (!latest || row.retainedTotal === null) continue;
      rows.push({
        projectId,
        projectName: projectNames.get(projectId) ?? projectId,
        currency: row.currency,
        impliedTotal: latest.impliedTotal,
        retainedTotal: row.retainedTotal,
        estimateDate: latest.recordedOn,
      });
    }
  }

  return { candidates: evaluateProjectBudgetOverrun(rows, rule, { monthKey }), unavailable: false };
}

async function marginErosionCandidates(
  workspaceId: string,
  asOf: Date,
  monthKey: string,
  rule: AlertRuleConfig,
): Promise<RuleOutcome> {
  if (!rule.enabled) return quiet();

  const { year, month } = parseMonthKey(monthKey);
  const monthStart = new Date(Date.UTC(year, month - 1, 1));

  let inputs;
  try {
    inputs = await readProfitabilityInputs(workspaceId, { from: monthStart, to: asOf });
  } catch (error) {
    if (isTooLarge(error)) return unavailable();
    throw error;
  }

  const result = calculateProfitability(inputs, { from: monthStart, to: asOf }, "v1");
  const rows: ProjectMarginInput[] = result.projects.map((row) => ({
    projectId: row.projectId,
    projectName: row.projectName ?? row.projectId,
    currency: row.currency,
    revenue: row.revenue,
    contributionMargin: row.contributionMargin,
  }));

  return { candidates: evaluateProjectMarginErosion(rows, rule, { monthKey }), unavailable: false };
}

async function reworkCandidates(
  workspaceId: string,
  asOf: Date,
  timeZone: string,
  monthKey: string,
  previousMonthKey: string,
  rule: AlertRuleConfig,
): Promise<RuleOutcome> {
  if (!rule.enabled) return quiet();
  const counts = await readReworkSignalCounts(workspaceId, { asOf, timeZone });
  if (counts === null) return unavailable();
  return {
    candidates: evaluateGrowingRework(counts, rule, { monthKey, previousMonthKey }),
    unavailable: false,
  };
}

async function aiCostAcceptanceCandidates(
  workspaceId: string,
  asOf: Date,
  timeZone: string,
  monthKey: string,
  previousMonthKey: string,
  rule: AlertRuleConfig,
): Promise<RuleOutcome> {
  if (!rule.enabled) return quiet();

  const [costs, acceptance] = await Promise.all([
    readAiCostByMonth(workspaceId, { asOf, previousMonthKey }),
    readAcceptanceByMonth(workspaceId, { asOf, timeZone }),
  ]);
  if (costs === null || acceptance === null) return unavailable();

  const rows = costs.map((row) => ({
    currency: row.currency,
    currentCost: row.currentCost,
    previousCost: row.previousCost,
    currentAccepted: acceptance.current.accepted,
    currentKnown: acceptance.current.known,
    previousAccepted: acceptance.previous.accepted,
    previousKnown: acceptance.previous.known,
  }));

  return {
    candidates: evaluateAiCostAcceptance(rows, rule, { monthKey, previousMonthKey }),
    unavailable: false,
  };
}

export type MarginRiskEvaluation = {
  candidates: AlertCandidate[];
  /**
   * Kinds left untouched this pass: inactive module or data that could not be read.
   * The engine keeps their stored episodes as they are instead of resolving them.
   */
  unavailable: AlertKind[];
};

/** All four margin-risk rules, in canonical alert-kind order. */
export async function evaluateMarginRiskCandidates(
  workspaceId: string,
  options: {
    asOf: Date;
    timeZone: string;
    ruleFor: (kind: AlertKind) => AlertRuleConfig;
  },
): Promise<MarginRiskEvaluation> {
  const monthKey = monthKeyOf(options.asOf);
  const previousMonthKey = shiftMonthKey(monthKey, -1);
  const modules = await readWorkspaceModules(workspaceId);
  const projectActive = modules.includes("micro-business");
  const agentsActive = modules.includes("agents");

  const [budget, margin, rework, aiAcceptance] = await Promise.all([
    projectActive
      ? budgetOverrunCandidates(
          workspaceId,
          options.asOf,
          monthKey,
          options.ruleFor("PROJECT_BUDGET_OVERRUN"),
        )
      : Promise.resolve(quiet()),
    projectActive
      ? marginErosionCandidates(
          workspaceId,
          options.asOf,
          monthKey,
          options.ruleFor("PROJECT_MARGIN_EROSION"),
        )
      : Promise.resolve(quiet()),
    agentsActive
      ? reworkCandidates(
          workspaceId,
          options.asOf,
          options.timeZone,
          monthKey,
          previousMonthKey,
          options.ruleFor("GROWING_REWORK"),
        )
      : Promise.resolve(quiet()),
    agentsActive
      ? aiCostAcceptanceCandidates(
          workspaceId,
          options.asOf,
          options.timeZone,
          monthKey,
          previousMonthKey,
          options.ruleFor("AI_COST_ACCEPTANCE_DROP"),
        )
      : Promise.resolve(quiet()),
  ]);

  const outcomes: [AlertKind, RuleOutcome][] = [
    ["PROJECT_BUDGET_OVERRUN", budget],
    ["PROJECT_MARGIN_EROSION", margin],
    ["GROWING_REWORK", rework],
    ["AI_COST_ACCEPTANCE_DROP", aiAcceptance],
  ];

  const unavailableKinds = new Set<AlertKind>();
  if (!projectActive) {
    unavailableKinds.add("PROJECT_BUDGET_OVERRUN");
    unavailableKinds.add("PROJECT_MARGIN_EROSION");
  }
  if (!agentsActive) {
    unavailableKinds.add("GROWING_REWORK");
    unavailableKinds.add("AI_COST_ACCEPTANCE_DROP");
  }
  for (const [kind, outcome] of outcomes) {
    if (outcome.unavailable) unavailableKinds.add(kind);
  }

  return {
    candidates: outcomes.flatMap(([, outcome]) => outcome.candidates),
    unavailable: [...unavailableKinds],
  };
}
