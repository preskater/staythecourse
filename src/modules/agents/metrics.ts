import Decimal from "decimal.js";
import { formatMoney, money, assertCurrency } from "@/lib/money";
import { formatCiDuration } from "@/modules/integrations/ci";
import type { AgentRunResult } from "./run";
import {
  AGENT_TASK_TYPE_LABELS,
  AGENT_TASK_TYPES,
  type AgentRunOutcome,
  type AgentTaskType,
} from "./taxonomy";

/**
 * Agent performance metrics (M13-05). Pure, no I/O.
 *
 * A group is one agent version and one task class (M13-03), so two models or two
 * kinds of work are never compared as if they were equivalent. `UNKNOWN` stays its
 * own visible group: nothing is guessed.
 *
 * Run-level definitions:
 * - success: `result = SUCCEEDED` over runs whose technical result is known;
 * - acceptance: `outcome = ACCEPTED` over runs whose outcome is not `UNKNOWN`
 *   (PARTIAL is not accepted);
 * - cost per success: per currency, the median of each successful run's summed
 *   linked cost entries; a success with no cost in that currency is unknown and
 *   excluded, never counted as zero;
 * - duration: seconds between `startedAt` and `endedAt`, both known;
 * - retries: known `retries` values.
 *
 * A rate or a median below `MIN_METRIC_SAMPLE` values is `insufficient`: its value
 * is withheld rather than presented as a trend. Zero known values is `no-data`.
 * The median is the middle value, or the average of the two middle values.
 *
 * Pull requests are reported separately, once per pull request. A pull request can
 * be linked to several runs and groups (M13-04), so review cycles, rework and
 * defects are never attributed to one run or one agent. The rows record an
 * association with a pull request, never causality.
 */

export const MIN_METRIC_SAMPLE = 5;

/** Upper bound of the run history read for one report. */
export const MAX_METRIC_RUNS = 10_000;

export type MetricState = "ok" | "insufficient" | "no-data";

export const METRIC_STATE_LABELS: Record<MetricState, string> = {
  ok: "À jour",
  insufficient: "Échantillon insuffisant",
  "no-data": "Aucune donnée",
};

export type RateMetric = {
  state: MetricState;
  value: string | null;
  sample: number;
  detail: string;
};

export type MedianMetric = RateMetric;

export type CostMedian = RateMetric & { currency: string };

export type CountMetric = {
  state: MetricState;
  value: string | null;
  detail: string;
};

export type RunCostInput = {
  amount: Decimal.Value;
  currency: string;
};

export type AgentRunMetricInput = {
  runId: string;
  agentId: string;
  agentName: string;
  version: number;
  taskType: AgentTaskType;
  result: AgentRunResult | null;
  outcome: AgentRunOutcome;
  startedAt: Date | null;
  endedAt: Date | null;
  retries: number | null;
  costs: readonly RunCostInput[];
  /** Distinct `DEFECT` signal URLs associated with the run. */
  defectUrls: readonly string[];
};

export type PullRequestMetricInput = {
  id: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  firstReviewAt: Date | null;
  reviewsCount: number;
  commitsCount: number;
  reviews: readonly { state: string }[];
  commits: readonly { committedAt: Date }[];
};

export type AgentLinkInput = {
  runId: string;
  pullRequest: PullRequestMetricInput;
};

export type AgentPerformanceInput = {
  runs: readonly AgentRunMetricInput[];
  links: readonly AgentLinkInput[];
  truncated: boolean;
};

export type AgentGroupMetrics = {
  agentId: string;
  agentName: string;
  version: number;
  taskType: AgentTaskType;
  taskTypeLabel: string;
  runs: number;
  success: RateMetric;
  acceptance: RateMetric;
  costPerSuccess: CostMedian[];
  duration: MedianMetric;
  retries: MedianMetric;
  unknown: {
    result: number;
    outcome: number;
    cost: number;
    duration: number;
    retries: number;
  };
};

export type AgentPullRequestMetrics = {
  id: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  /** Agent versions and task classes whose runs link to this pull request. */
  groups: string[];
  reviewCycles: CountMetric;
  reworkCommits: CountMetric;
  defects: CountMetric;
};

export type AgentPerformanceReport = {
  runCount: number;
  classifiedRuns: number;
  groupCount: number;
  pullRequestCount: number;
  truncated: boolean;
  groups: AgentGroupMetrics[];
  pullRequests: AgentPullRequestMetrics[];
  unattachedDefects: number;
};

const TASK_ORDER = new Map(AGENT_TASK_TYPES.map((taskType, index) => [taskType, index]));

function stateFor(sample: number): MetricState {
  if (sample === 0) return "no-data";
  return sample < MIN_METRIC_SAMPLE ? "insufficient" : "ok";
}

function percent(numerator: number, sample: number): string {
  return new Intl.NumberFormat("fr-FR", {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(numerator / sample);
}

function rateMetric(numerator: number, sample: number, what: string): RateMetric {
  const state = stateFor(sample);
  return {
    state,
    value: state === "ok" ? percent(numerator, sample) : null,
    sample,
    detail:
      sample === 0
        ? `Aucun run avec ${what} connu.`
        : `${numerator}/${sample} runs avec ${what} connu${
            state === "insufficient" ? ` ; seuil de ${MIN_METRIC_SAMPLE}` : ""
          }.`,
  };
}

function medianNumber(values: readonly number[]): number | null {
  if (values.length === 0) return null;

  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function medianDecimal(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;

  const sorted = [...values].sort((left, right) => left.comparedTo(right));
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : sorted[middle - 1].plus(sorted[middle]).dividedBy(2);
}

function medianMetric(
  values: readonly number[],
  format: (value: number) => string,
  what: string,
): MedianMetric {
  const state = stateFor(values.length);
  const median = medianNumber(values);
  return {
    state,
    value: state === "ok" && median !== null ? format(median) : null,
    sample: values.length,
    detail:
      state === "no-data"
        ? `Aucune ${what} connue.`
        : `${values.length} ${what} connue(s)${state === "insufficient" ? ` ; seuil de ${MIN_METRIC_SAMPLE}` : ""}.`,
  };
}

function costTotalsByCurrency(run: AgentRunMetricInput): Map<string, Decimal> {
  const totals = new Map<string, Decimal>();
  for (const cost of run.costs) {
    const current = totals.get(cost.currency) ?? new Decimal(0);
    totals.set(cost.currency, current.plus(new Decimal(cost.amount.toString())));
  }
  return totals;
}

function costPerSuccess(runs: readonly AgentRunMetricInput[]): CostMedian[] {
  const byCurrency = new Map<string, Decimal[]>();

  for (const run of runs) {
    if (run.result !== "SUCCEEDED") continue;
    for (const [currency, total] of costTotalsByCurrency(run)) {
      const values = byCurrency.get(currency) ?? [];
      values.push(total);
      byCurrency.set(currency, values);
    }
  }

  return [...byCurrency.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, values]) => {
      const state = stateFor(values.length);
      const median = medianDecimal(values);
      return {
        currency,
        state,
        value: state === "ok" && median ? formatMoney(money(median, assertCurrency(currency))) : null,
        sample: values.length,
        detail: `${values.length} réussite(s) avec un coût connu en ${currency}${
          state === "insufficient" ? ` ; seuil de ${MIN_METRIC_SAMPLE}` : ""
        }.`,
      };
    });
}

function groupMetrics(runs: readonly AgentRunMetricInput[]): AgentGroupMetrics {
  const knownResults = runs.filter((run) => run.result !== null);
  const successes = knownResults.filter((run) => run.result === "SUCCEEDED");
  const knownOutcomes = runs.filter((run) => run.outcome !== "UNKNOWN");
  const accepted = knownOutcomes.filter((run) => run.outcome === "ACCEPTED");
  const durations = runs
    .filter((run) => run.startedAt !== null && run.endedAt !== null)
    .map((run) => Math.max(0, (run.endedAt!.getTime() - run.startedAt!.getTime()) / 1000));
  const retries = runs
    .filter((run) => run.retries !== null)
    .map((run) => run.retries as number);
  const first = runs[0];

  return {
    agentId: first.agentId,
    agentName: first.agentName,
    version: first.version,
    taskType: first.taskType,
    taskTypeLabel: AGENT_TASK_TYPE_LABELS[first.taskType],
    runs: runs.length,
    success: rateMetric(successes.length, knownResults.length, "un résultat technique"),
    acceptance: rateMetric(accepted.length, knownOutcomes.length, "un résultat d'acceptation"),
    costPerSuccess: costPerSuccess(runs),
    duration: medianMetric(durations, (value) => formatCiDuration(Math.round(value)), "durée"),
    retries: medianMetric(
      retries,
      (value) =>
        new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 }).format(value),
      "valeur de réessais",
    ),
    unknown: {
      result: runs.filter((run) => run.result === null).length,
      outcome: runs.filter((run) => run.outcome === "UNKNOWN").length,
      cost: runs.filter((run) => run.costs.length === 0).length,
      duration: runs.filter((run) => run.startedAt === null || run.endedAt === null).length,
      retries: runs.filter((run) => run.retries === null).length,
    },
  };
}

function countMetric(value: number, detail: string): CountMetric {
  return { state: "ok", value: String(value), detail };
}

function pullRequestMetrics(
  pullRequest: PullRequestMetricInput,
  groups: ReadonlySet<string>,
  defectUrls: ReadonlySet<string>,
): AgentPullRequestMetrics {
  const reviewsComplete = pullRequest.reviews.length >= pullRequest.reviewsCount;
  const commitsComplete = pullRequest.commits.length >= pullRequest.commitsCount;

  const reviewCycles: CountMetric = reviewsComplete
    ? countMetric(
        pullRequest.reviews.filter((review) => review.state === "CHANGES_REQUESTED").length,
        "revue(s) « modifications demandées » lue(s).",
      )
    : {
        state: "insufficient",
        value: null,
        detail: "Liste des revues tronquée par le fournisseur.",
      };

  const reworkCommits: CountMetric =
    pullRequest.firstReviewAt === null
      ? {
          state: "no-data",
          value: null,
          detail: "Aucune revue lue : la reprise ne peut pas être mesurée.",
        }
      : !reviewsComplete || !commitsComplete
        ? {
            state: "insufficient",
            value: null,
            detail: "Revues ou commits tronqués par le fournisseur.",
          }
        : countMetric(
            pullRequest.commits.filter(
              (commit) => commit.committedAt.getTime() > pullRequest.firstReviewAt!.getTime(),
            ).length,
            "commit(s) après la première revue.",
          );

  return {
    id: pullRequest.id,
    repository: pullRequest.repository,
    number: pullRequest.number,
    title: pullRequest.title,
    url: pullRequest.url,
    groups: [...groups].sort((left, right) => left.localeCompare(right, "fr")),
    reviewCycles,
    reworkCommits,
    defects: countMetric(defectUrls.size, "défaut(s) associé(s), dédupliqué(s) par URL."),
  };
}

/** Builds the whole report from stored runs and their links. */
export function buildAgentPerformance(input: AgentPerformanceInput): AgentPerformanceReport {
  const runById = new Map(input.runs.map((run) => [run.runId, run]));

  const grouped = new Map<string, AgentRunMetricInput[]>();
  for (const run of input.runs) {
    const key = `${run.agentId}\u0000${run.version}\u0000${run.taskType}`;
    const runs = grouped.get(key) ?? [];
    runs.push(run);
    grouped.set(key, runs);
  }

  const groups = [...grouped.values()]
    .map(groupMetrics)
    .sort(
      (left, right) =>
        left.agentName.localeCompare(right.agentName, "fr") ||
        right.version - left.version ||
        (TASK_ORDER.get(left.taskType) ?? 0) - (TASK_ORDER.get(right.taskType) ?? 0),
    );

  const pullRequests = new Map<
    string,
    { pullRequest: PullRequestMetricInput; groups: Set<string>; defectUrls: Set<string> }
  >();
  const attachedDefects = new Set<string>();

  for (const link of input.links) {
    const run = runById.get(link.runId);
    if (!run) continue;

    const entry = pullRequests.get(link.pullRequest.id) ?? {
      pullRequest: link.pullRequest,
      groups: new Set<string>(),
      defectUrls: new Set<string>(),
    };
    entry.groups.add(`${run.agentName} v${run.version} · ${AGENT_TASK_TYPE_LABELS[run.taskType]}`);
    for (const url of run.defectUrls) {
      entry.defectUrls.add(url);
      attachedDefects.add(url);
    }
    pullRequests.set(link.pullRequest.id, entry);
  }

  const allDefects = new Set(input.runs.flatMap((run) => run.defectUrls));
  const pullRequestRows = [...pullRequests.values()]
    .map(({ pullRequest, groups: linkedGroups, defectUrls }) =>
      pullRequestMetrics(pullRequest, linkedGroups, defectUrls),
    )
    .sort(
      (left, right) =>
        left.repository.localeCompare(right.repository) || left.number - right.number,
    );

  return {
    runCount: input.runs.length,
    classifiedRuns: input.runs.filter((run) => run.taskType !== "UNKNOWN").length,
    groupCount: groups.length,
    pullRequestCount: pullRequestRows.length,
    truncated: input.truncated,
    groups,
    pullRequests: pullRequestRows,
    unattachedDefects: [...allDefects].filter((url) => !attachedDefects.has(url)).length,
  };
}
