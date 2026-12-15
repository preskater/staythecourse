import Decimal from "decimal.js";
import { formatMonthLabel, monthRange } from "@/lib/dates";
import { assertCurrency, money, formatMoney } from "@/lib/money";
import type { AgentRunResult } from "@/modules/agents/run";
import type { AgentRunOutcome } from "@/modules/agents/taxonomy";
import type { CiMinuteRateInput } from "./actions-costs";
import type { CiRunnerKind } from "./domain";

/**
 * Waste findings (M17-04). Pure, no I/O and no clock.
 *
 * Read-only observations for one calendar month; aggregate only — no author, reviewer,
 * initiator or developer attribution, and no blame wording. Every finding carries the
 * rule it applied, its window, counts that reconcile with the bounded source rows, and
 * per-currency amounts without conversion. Missing data is an unknown counter, never
 * zero; a truncated source marks the finding partial.
 *
 * Rules (all on rows inside `[monthStart, nextMonthStart)`):
 * - FAILED_AGENT_RUNS: agent runs created in the month with technical result FAILED;
 *   amounts = summed linked cost entries per currency (a run without linked cost is
 *   counted separately, never as zero);
 * - ABANDONED_WORK: agent runs created in the month with outcome CANCELLED or
 *   SUPERSEDED (stopped or replaced); UNKNOWN stays unknown; same cost rule. The two
 *   rules are independent, so one run may appear in both findings;
 * - REPEATED_REVIEW: pull requests linked to at least one agent run and updated in the
 *   month, with a complete review list containing at least two CHANGES_REQUESTED
 *   reviews; cycles = CHANGES_REQUESTED count, extra cycles beyond the first, rework
 *   commits after firstReviewAt when the commit list is complete. GitLab exposes no
 *   CHANGES_REQUESTED verdict, so cycles come from GitHub only;
 * - FLAKY_TESTS: not measurable — no test-level result is stored, and no proxy is
 *   invented;
 * - CI_RERUNS: CI jobs started in the month with runAttempt > 1; amount = rounded-up
 *   job minutes × runner factor × latest matching rate effective at month end (the
 *   M14-07 formula); jobs without duration or rate are counted unknown, never zero.
 *   GitLab jobs always carry attempt 1, so only GitHub reruns are observable;
 * - SUPERSEDED_PIPELINES: CI runs started in the month with conclusion
 *   cancelled/canceled and another stored run of the same connection, repository,
 *   workflow and branch started strictly later. A cancellation is not judged as waste
 *   by cause; this is a mechanical observation.
 */

export const WASTE_FINDING_KINDS = [
  "FAILED_AGENT_RUNS",
  "ABANDONED_WORK",
  "REPEATED_REVIEW",
  "FLAKY_TESTS",
  "CI_RERUNS",
  "SUPERSEDED_PIPELINES",
] as const;
export type WasteFindingKind = (typeof WASTE_FINDING_KINDS)[number];

export type WasteFindingState = "ok" | "no-data" | "partial" | "not-measurable";

export type WasteAmountRow = { currency: string; amount: string };

export type WasteFinding = {
  kind: WasteFindingKind;
  label: string;
  state: WasteFindingState;
  rule: string;
  window: { monthKey: string; from: string; toExclusive: string };
  counts: Record<string, number>;
  amounts: WasteAmountRow[];
  unknown: Record<string, number>;
  note: string;
};

export type WasteReport = {
  monthKey: string;
  periodLabel: string;
  window: { monthKey: string; from: string; toExclusive: string };
  agentsIncluded: boolean;
  findings: WasteFinding[];
  truncated: boolean;
};

export type WasteAgentRunInput = {
  result: AgentRunResult | null;
  outcome: AgentRunOutcome;
  createdAt: Date;
  costs: readonly { amount: Decimal.Value; currency: string }[];
};

export type WastePullRequestInput = {
  provider: string;
  providerUpdatedAt: Date;
  firstReviewAt: Date | null;
  reviewsCount: number;
  commitsCount: number;
  childrenTruncated: boolean;
  reviews: readonly { state: string }[];
  commits: readonly { committedAt: Date }[];
};

export type WasteCiRunInput = {
  connectionId: string;
  externalId: string;
  repository: string;
  workflowName: string;
  branch: string | null;
  conclusion: string | null;
  startedAt: Date;
};

export type WasteCiJobInput = {
  connectionId: string;
  conclusion: string | null;
  runAttempt: number;
  runnerClass: string | null;
  runnerKind: CiRunnerKind | null;
  startedAt: Date | null;
  completedAt: Date | null;
};

export type WasteTruncated = {
  agentRuns: boolean;
  pullRequests: boolean;
  ciRuns: boolean;
  ciJobs: boolean;
};

function inRange(value: Date, start: Date, endExclusive: Date): boolean {
  const time = value.getTime();
  return time >= start.getTime() && time < endExclusive.getTime();
}

function amountsFromMap(map: Map<string, Decimal>): WasteAmountRow[] {
  return [...map.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, amount]) => ({
      currency,
      amount: amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    }));
}

function addAmount(map: Map<string, Decimal>, currency: string, amount: Decimal): void {
  map.set(currency, (map.get(currency) ?? new Decimal(0)).plus(amount));
}

function sourceState(sourceCount: number, truncated: boolean): WasteFindingState {
  if (truncated) {
    return "partial";
  }
  return sourceCount === 0 ? "no-data" : "ok";
}

function agentCostSummary(runs: readonly WasteAgentRunInput[]) {
  const amounts = new Map<string, Decimal>();
  let runsWithCost = 0;
  let runsWithoutCost = 0;

  for (const run of runs) {
    if (run.costs.length === 0) {
      runsWithoutCost += 1;
      continue;
    }
    runsWithCost += 1;
    for (const cost of run.costs) {
      const currency = assertCurrency(cost.currency);
      addAmount(amounts, currency, new Decimal(cost.amount.toString()));
    }
  }

  return { amounts: amountsFromMap(amounts), runsWithCost, runsWithoutCost };
}

function jobMinutes(job: WasteCiJobInput): number | null {
  if (!job.startedAt || !job.completedAt) {
    return null;
  }
  const seconds = Math.max(0, (job.completedAt.getTime() - job.startedAt.getTime()) / 1000);
  const minutes = Math.ceil(seconds / 60);
  return minutes > 0 ? minutes : null;
}

function rateForJob(
  rates: readonly CiMinuteRateInput[],
  job: WasteCiJobInput,
  periodEnd: Date,
): CiMinuteRateInput | null {
  if (!job.runnerClass || !job.runnerKind) {
    return null;
  }
  return (
    rates.filter(
      (rate) =>
        (!rate.connectionId || rate.connectionId === job.connectionId) &&
        rate.runnerClass === job.runnerClass &&
        rate.kind === job.runnerKind &&
        rate.effectiveFrom.getTime() <= periodEnd.getTime(),
    ).sort((left, right) => right.effectiveFrom.getTime() - left.effectiveFrom.getTime())[0] ??
    null
  );
}

function isCancelled(conclusion: string | null): boolean {
  if (!conclusion) {
    return false;
  }
  const normalized = conclusion.toLowerCase();
  return normalized === "cancelled" || normalized === "canceled";
}

export function buildWasteReport(input: {
  monthKey: string;
  agentRuns: readonly WasteAgentRunInput[];
  pullRequests: readonly WastePullRequestInput[];
  ciRuns: readonly WasteCiRunInput[];
  ciJobs: readonly WasteCiJobInput[];
  ciRates: readonly CiMinuteRateInput[];
  includeAgents?: boolean;
  truncated: WasteTruncated;
}): WasteReport {
  const year = Number(input.monthKey.slice(0, 4));
  const month = Number(input.monthKey.slice(5, 7));
  const range = monthRange(year, month);
  const window = {
    monthKey: input.monthKey,
    from: range.start.toISOString().slice(0, 10),
    toExclusive: range.end.toISOString().slice(0, 10),
  };
  const reportsAgents = input.includeAgents ?? true;
  const findings: WasteFinding[] = [];

  if (reportsAgents) {
    const runs = input.agentRuns.filter((run) => inRange(run.createdAt, range.start, range.end));

    const failedRuns = runs.filter((run) => run.result === "FAILED");
    const failedCosts = agentCostSummary(failedRuns);
    findings.push({
      kind: "FAILED_AGENT_RUNS",
      label: "Runs d'agent en échec",
      state: sourceState(runs.length, input.truncated.agentRuns),
      rule:
        "runs d'agent créés dans le mois dont le résultat technique est FAILED ; coût = somme des entrées de coût liées, par devise.",
      window,
      counts: {
        sourceRuns: runs.length,
        failedRuns: failedRuns.length,
        runsWithCost: failedCosts.runsWithCost,
        runsWithoutCost: failedCosts.runsWithoutCost,
      },
      amounts: failedCosts.amounts,
      unknown: {},
      note: "Un run sans coût lié est compté à part, jamais comme zéro. Les runs FAILED et les travaux abandonnés suivent des règles indépendantes.",
    });

    const abandonedRuns = runs.filter(
      (run) => run.outcome === "CANCELLED" || run.outcome === "SUPERSEDED",
    );
    const abandonedCosts = agentCostSummary(abandonedRuns);
    findings.push({
      kind: "ABANDONED_WORK",
      label: "Travail abandonné",
      state: sourceState(runs.length, input.truncated.agentRuns),
      rule:
        "runs d'agent créés dans le mois dont le résultat d'acceptation est CANCELLED ou SUPERSEDED (arrêté ou remplacé) ; coût = somme des entrées de coût liées, par devise.",
      window,
      counts: {
        sourceRuns: runs.length,
        abandonedRuns: abandonedRuns.length,
        runsWithCost: abandonedCosts.runsWithCost,
        runsWithoutCost: abandonedCosts.runsWithoutCost,
      },
      amounts: abandonedCosts.amounts,
      unknown: {},
      note: "Un résultat d'acceptation inconnu reste inconnu, jamais compté comme abandonné. Un run peut relever à la fois de cette règle et de celle des échecs techniques.",
    });

    const pullRequests = input.pullRequests.filter((pr) =>
      inRange(pr.providerUpdatedAt, range.start, range.end),
    );
    let repeatedPrs = 0;
    let truncatedPrs = 0;
    let reviewCycles = 0;
    let extraCycles = 0;
    let reworkCommits = 0;
    let reworkUnknownPrs = 0;
    for (const pr of pullRequests) {
      if (pr.reviews.length < pr.reviewsCount) {
        truncatedPrs += 1;
        continue;
      }
      const cycles = pr.reviews.filter((review) => review.state === "CHANGES_REQUESTED").length;
      if (cycles < 2) {
        continue;
      }
      repeatedPrs += 1;
      reviewCycles += cycles;
      extraCycles += cycles - 1;
      if (pr.commits.length < pr.commitsCount || pr.firstReviewAt === null) {
        reworkUnknownPrs += 1;
        continue;
      }
      reworkCommits += pr.commits.filter(
        (commit) => commit.committedAt.getTime() > pr.firstReviewAt!.getTime(),
      ).length;
    }
    const repeatedState: WasteFindingState =
      input.truncated.pullRequests
        ? "partial"
        : pullRequests.length === 0
          ? "no-data"
          : truncatedPrs > 0
            ? "partial"
            : "ok";
    findings.push({
      kind: "REPEATED_REVIEW",
      label: "Revues répétées",
      state: repeatedState,
      rule:
        "pull requests liées à au moins un run d'agent et mises à jour dans le mois dont la liste complète des revues contient au moins deux verdicts CHANGES_REQUESTED ; reprise = commits après la première revue lorsque la liste des commits est complète.",
      window,
      counts: {
        sourcePrs: pullRequests.length,
        repeatedPrs,
        truncatedPrs,
        reviewCycles,
        extraCycles,
        reworkCommits,
      },
      amounts: [],
      unknown: { reworkUnknownPrs },
      note: "GitLab n'expose pas le verdict CHANGES_REQUESTED (approbations seulement) : les cycles comptés viennent de GitHub. Une liste de revues ou de commits tronquée laisse la pull request hors du comptage et marque le constat partiel.",
    });
  }

  findings.push({
    kind: "FLAKY_TESTS",
    label: "Tests instables",
    state: "not-measurable",
    rule: "échec puis réussite d'un même test sans changement de code.",
    window,
    counts: {},
    amounts: [],
    unknown: {},
    note: "Non mesurable : aucun résultat de test n'est stocké, seules les métadonnées d'exécution CI le sont. Aucun indicateur de remplacement n'est inventé.",
  });

  const monthJobs = input.ciJobs.filter(
    (job) => job.startedAt !== null && inRange(job.startedAt, range.start, range.end),
  );
  const reruns = monthJobs.filter((job) => job.runAttempt > 1);
  const rerunAmounts = new Map<string, Decimal>();
  let costedJobs = 0;
  let unknownDurationJobs = 0;
  let unknownRateJobs = 0;
  for (const job of reruns) {
    const minutes = jobMinutes(job);
    if (minutes === null) {
      unknownDurationJobs += 1;
      continue;
    }
    const rate = rateForJob(input.ciRates, job, range.end);
    if (!rate) {
      unknownRateJobs += 1;
      continue;
    }
    const currency = assertCurrency(rate.currency);
    const billable = new Decimal(rate.amountPerMinute.toString())
      .times(minutes)
      .times(new Decimal(rate.factor.toString()));
    addAmount(rerunAmounts, currency, billable);
    costedJobs += 1;
  }
  findings.push({
    kind: "CI_RERUNS",
    label: "Relances CI",
    state: sourceState(monthJobs.length, input.truncated.ciJobs),
    rule:
      "jobs CI démarrés dans le mois avec runAttempt > 1 ; montant = minutes facturables (durée arrondie à la minute supérieure) × facteur de la classe de runner × dernier tarif applicable à la fin du mois, par devise.",
    window,
    counts: {
      sourceJobs: monthJobs.length,
      rerunJobs: reruns.length,
      costedJobs,
    },
    amounts: amountsFromMap(rerunAmounts),
    unknown: { unknownDurationJobs, unknownRateJobs },
    note: "GitLab ne fournit pas de numéro de tentative (runAttempt toujours 1) : seules les relances GitHub sont observables. Un job sans durée ou sans tarif reste compté, son montant est inconnu, jamais zéro.",
  });

  const monthRuns = input.ciRuns.filter((run) =>
    inRange(run.startedAt, range.start, range.end),
  );
  const cancelledRuns = monthRuns.filter((run) => isCancelled(run.conclusion));
  const superseded = cancelledRuns.filter((run) =>
    input.ciRuns.some(
      (candidate) =>
        candidate !== run &&
        candidate.connectionId === run.connectionId &&
        candidate.repository === run.repository &&
        candidate.workflowName === run.workflowName &&
        candidate.branch === run.branch &&
        candidate.startedAt.getTime() > run.startedAt.getTime(),
    ),
  );
  findings.push({
    kind: "SUPERSEDED_PIPELINES",
    label: "Pipelines remplacées",
    state: sourceState(monthRuns.length, input.truncated.ciRuns),
    rule:
      "exécutions CI démarrées dans le mois avec conclusion cancelled ou canceled et une autre exécution stockée de la même connexion, du même dépôt, workflow et de la même branche démarrée strictement plus tard.",
    window,
    counts: {
      sourceCiRuns: monthRuns.length,
      cancelledRuns: cancelledRuns.length,
      supersededRuns: superseded.length,
    },
    amounts: [],
    unknown: { cancelledWithoutLaterRun: cancelledRuns.length - superseded.length },
    note: "Constat mécanique d'annulation suivie d'une autre exécution : la cause n'est pas jugée. Les exécutions annulées sans exécution ultérieure stockée sont comptées à part.",
  });

  return {
    monthKey: input.monthKey,
    periodLabel: formatMonthLabel(year, month),
    window,
    agentsIncluded: reportsAgents,
    findings,
    truncated:
      input.truncated.agentRuns ||
      input.truncated.pullRequests ||
      input.truncated.ciRuns ||
      input.truncated.ciJobs,
  };
}

/** Formats a finding amount for display; display only. */
export function formatWasteAmount(row: WasteAmountRow): string {
  return formatMoney(money(new Decimal(row.amount), assertCurrency(row.currency)));
}
