import Decimal from "decimal.js";
import { fromCents, toCents } from "@/modules/ai-costs/allocation";
import {
  attributeCostEntry,
  recognisedRevenue,
  type CostEntryInput,
  type RevenueDocumentInput,
} from "@/modules/profitability/rules";
import { MIN_METRIC_SAMPLE, type MetricState } from "./metrics";
import type { AgentRunOutcome } from "./taxonomy";

/**
 * Agent cost coverage metrics (M15-04): pure functions, no I/O, no clock.
 *
 * Coverage is a **ratio** between the recognised revenue of the projects that carry
 * an agent cost and that agent cost — nothing more. It is never a causal return on
 * investment, never attributed to one agent and never a per-person figure. Only
 * workspace-level and project-level aggregates exist here.
 *
 * Formulas (shown next to the metrics and repeated in the docs), per currency, never
 * converted:
 *
 * - **Coverage** = recognised revenue (profitability rules v1, lifetime to the as-of
 *   day) of the projects with a positive attributed agent cost ÷ that attributed agent
 *   cost. Agent cost is the distinct set of ledger entries linked to runs (an entry
 *   linked to several runs counts once), attributed by profitability rules v1
 *   (allocations first, remainder to the entry's project); the unallocated share is
 *   reported separately and stays outside the ratio.
 * - **Cost per accepted task** = sum of linked run costs (each run's linked entries)
 *   ÷ number of runs whose outcome is ACCEPTED.
 * - **Cost per merged change** = the same total run cost ÷ number of distinct pull
 *   requests with state MERGED linked to runs.
 * - **Rework ratio** = distinct REVERT/DEFECT/ROLLBACK signals (kind + URL) associated
 *   with runs ÷ number of distinct merged pull requests linked to runs.
 *
 * Sample size: below `MIN_METRIC_SAMPLE` values the value is withheld (`insufficient`);
 * with no eligible sample it is `no-data`. Missing data is never rendered as zero.
 */

export const AGENT_COST_COVERAGE_FORMULAS = {
  coverage:
    "Couverture = revenu reconnu (règles de rentabilité v1) des projets portant un coût d'agent positif ÷ coût des entrées du registre liées aux runs, attribuées à ces projets (répartitions d'abord, reste au projet de l'entrée ; une entrée liée à plusieurs runs est comptée une fois). C'est un ratio, jamais une causalité ni un retour sur investissement.",
  costPerAcceptedTask:
    "Coût par tâche acceptée = somme des coûts liés aux runs (par devise) ÷ nombre de runs au résultat d'acceptation « Accepté ».",
  costPerMergedChange:
    "Coût par changement fusionné = somme des coûts liés aux runs (par devise) ÷ nombre de pull requests fusionnées distinctes liées aux runs.",
  reworkRatio:
    "Taux de reprise = signaux REVERT/DEFECT/ROLLBACK distincts (type + URL) associés aux runs ÷ nombre de pull requests fusionnées distinctes liées aux runs.",
} as const;

export const COST_COVERAGE_METRIC_LABELS = {
  coverage: "Couverture",
  costPerAcceptedTask: "Coût par tâche acceptée",
  costPerMergedChange: "Coût par changement fusionné",
  reworkRatio: "Taux de reprise",
} as const;

export type SampleState = MetricState;

function stateFor(sample: number): SampleState {
  if (sample === 0) return "no-data";
  return sample < MIN_METRIC_SAMPLE ? "insufficient" : "ok";
}

const ZERO = BigInt(0);

/** Half-up integer division, symmetric for negative numerators. */
function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < ZERO;
  const absolute = negative ? -numerator : numerator;
  const quotient = absolute / denominator;
  const remainder = absolute % denominator;
  const rounded = remainder * BigInt(2) >= denominator ? quotient + BigInt(1) : quotient;
  return negative ? -rounded : rounded;
}

/** One ledger entry linked to a run, with the drill-down fields the attribution needs. */
export type CoverageCostEntry = CostEntryInput & { id: string };

export type CoverageRunInput = {
  runId: string;
  outcome: AgentRunOutcome;
  /** Ledger entries linked to this run. */
  costs: readonly CoverageCostEntry[];
  /** Pull requests linked to this run (all states). */
  pullRequestIds: readonly string[];
  /** Linked pull requests whose state is MERGED. */
  mergedPullRequestIds: readonly string[];
  reworkSignals: readonly { kind: string; url: string }[];
};

export type CoverageRevenueInputs = {
  projects: readonly { id: string; name: string }[];
  revenueDocuments: readonly RevenueDocumentInput[];
};

export type CoverageInputs = {
  runs: readonly CoverageRunInput[];
  /** `null` when the `micro-business` module is inactive: coverage is not computed. */
  revenue: CoverageRevenueInputs | null;
};

export type CoverageProjectRow = {
  projectId: string;
  projectName: string | null;
  currency: string;
  revenue: Decimal;
  agentCost: Decimal;
  /** revenue ÷ agentCost, only when the currency sample is sufficient. */
  coverage: Decimal | null;
};

export type CoverageCurrencyRow = {
  currency: string;
  revenue: Decimal;
  agentCost: Decimal;
  sample: number;
  state: SampleState;
  /** Aggregate ratio, only when the sample is sufficient. */
  coverage: Decimal | null;
  projects: CoverageProjectRow[];
};

export type AgentSpendSummary = {
  currency: string;
  /** Sum of every attributed share of the distinct entries. */
  attributedCost: Decimal;
  /** Unallocated remainder of the distinct entries (stays outside coverage). */
  unattributedCost: Decimal;
};

export type CurrencyCostMetric = {
  currency: string;
  totalCost: Decimal;
  sample: number;
  state: SampleState;
  /** totalCost ÷ sample, rounded half-up to the cent, only when `ok`. */
  value: Decimal | null;
};

export type ReworkRatio = {
  signals: number;
  mergedPullRequests: number;
  sample: number;
  state: SampleState;
  /** signals ÷ merged pull requests, only when `ok`. */
  ratio: Decimal | null;
};

export type AgentCostCoverageReport = {
  asOf: Date;
  truncated: boolean;
  revenueAvailable: boolean;
  runs: number;
  runsWithCost: number;
  acceptedRuns: number;
  mergedPullRequests: number;
  coverage: CoverageCurrencyRow[];
  spend: AgentSpendSummary[];
  costPerAcceptedTask: CurrencyCostMetric[];
  costPerMergedChange: CurrencyCostMetric[];
  rework: ReworkRatio;
};

function keyOf(currency: string, projectId: string): string {
  return `${currency}\u0000${projectId}`;
}

/** Run-level spend per currency: every run's linked entries, summed over runs. */
function runSpendByCurrency(runs: readonly CoverageRunInput[]): Map<string, bigint> {
  const spend = new Map<string, bigint>();
  for (const run of runs) {
    // A run may not link the same entry twice, but dedupe defensively by entry id.
    const seen = new Set<string>();
    for (const entry of run.costs) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const currency = entry.currency.trim();
      spend.set(currency, (spend.get(currency) ?? ZERO) + toCents(entry.amount));
    }
  }
  return spend;
}

function costMetric(
  spend: ReadonlyMap<string, bigint>,
  sample: number,
): CurrencyCostMetric[] {
  const state = stateFor(sample);
  return [...spend.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, cents]) => ({
      currency,
      totalCost: fromCents(cents),
      sample,
      state,
      value:
        state === "ok" && sample > 0
          ? fromCents(roundHalfUpDiv(cents, BigInt(sample)))
          : null,
    }));
}

export function calculateAgentCostCoverage(
  inputs: CoverageInputs,
  asOf: Date,
  options: { truncated?: boolean } = {},
): AgentCostCoverageReport {
  const runs = inputs.runs;
  const runsWithCost = runs.filter((run) => run.costs.length > 0).length;
  const acceptedRuns = runs.filter((run) => run.outcome === "ACCEPTED").length;

  const mergedPullRequestIds = new Set<string>();
  const signalKeys = new Set<string>();
  for (const run of runs) {
    for (const id of run.mergedPullRequestIds) mergedPullRequestIds.add(id);
    for (const signal of run.reworkSignals) {
      signalKeys.add(`${signal.kind}\u0000${signal.url}`);
    }
  }
  const mergedPullRequests = mergedPullRequestIds.size;
  const signals = signalKeys.size;

  // Distinct ledger entries linked to runs: the coverage perimeter, each entry once.
  const distinctEntries = new Map<string, CoverageCostEntry>();
  for (const run of runs) {
    for (const entry of run.costs) {
      if (!distinctEntries.has(entry.id)) {
        distinctEntries.set(entry.id, { ...entry, currency: entry.currency.trim() });
      }
    }
  }

  const spendTotals = new Map<string, { attributed: bigint; unattributed: bigint }>();
  const agentCostByKey = new Map<string, bigint>();
  for (const entry of distinctEntries.values()) {
    const totals = spendTotals.get(entry.currency) ?? { attributed: ZERO, unattributed: ZERO };
    for (const [projectId, cents] of attributeCostEntry(entry)) {
      if (projectId === null) {
        totals.unattributed += cents;
      } else {
        totals.attributed += cents;
        const key = keyOf(entry.currency, projectId);
        agentCostByKey.set(key, (agentCostByKey.get(key) ?? ZERO) + cents);
      }
    }
    spendTotals.set(entry.currency, totals);
  }

  const spend: AgentSpendSummary[] = [...spendTotals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, totals]) => ({
      currency,
      attributedCost: fromCents(totals.attributed),
      unattributedCost: fromCents(totals.unattributed),
    }));

  const coverage: CoverageCurrencyRow[] = [];
  if (inputs.revenue !== null) {
    const names = new Map(inputs.revenue.projects.map((project) => [project.id, project.name]));
    const revenueByKey = new Map<string, bigint>();
    for (const document of inputs.revenue.revenueDocuments) {
      const currency = document.currency.trim();
      const { day, cents } = recognisedRevenue({ ...document, currency });
      if (day > asOf) continue;
      const key = keyOf(currency, document.projectId);
      revenueByKey.set(key, (revenueByKey.get(key) ?? ZERO) + cents);
    }

    const currencies = [
      ...new Set(
        [...agentCostByKey.entries()]
          .filter(([, cents]) => cents > ZERO)
          .map(([key]) => key.split("\u0000")[0]),
      ),
    ].sort();

    for (const currency of currencies) {
      const projects = [...agentCostByKey.entries()]
        .filter(([key, cents]) => key.startsWith(`${currency}\u0000`) && cents > ZERO)
        .map(([key, cents]) => ({ projectId: key.split("\u0000")[1], cents }))
        .sort((left, right) => {
          const leftName = names.get(left.projectId) ?? left.projectId;
          const rightName = names.get(right.projectId) ?? right.projectId;
          return leftName.localeCompare(rightName) || left.projectId.localeCompare(right.projectId);
        });

      const sample = projects.length;
      const state = stateFor(sample);
      const revenueCents = projects.reduce(
        (total, project) => total + (revenueByKey.get(keyOf(currency, project.projectId)) ?? ZERO),
        ZERO,
      );
      const costCents = projects.reduce((total, project) => total + project.cents, ZERO);
      const currencyCoverage =
        state === "ok" && costCents > ZERO
          ? fromCents(revenueCents).dividedBy(fromCents(costCents))
          : null;

      coverage.push({
        currency,
        revenue: fromCents(revenueCents),
        agentCost: fromCents(costCents),
        sample,
        state,
        coverage: currencyCoverage,
        projects: projects.map((project) => ({
          projectId: project.projectId,
          projectName: names.get(project.projectId) ?? null,
          currency,
          revenue: fromCents(revenueByKey.get(keyOf(currency, project.projectId)) ?? ZERO),
          agentCost: fromCents(project.cents),
          coverage:
            state === "ok"
              ? fromCents(revenueByKey.get(keyOf(currency, project.projectId)) ?? ZERO).dividedBy(
                  fromCents(project.cents),
                )
              : null,
        })),
      });
    }
  }

  const runSpend = runSpendByCurrency(runs);
  const reworkState = stateFor(mergedPullRequests);
  const reworkRatio =
    reworkState === "ok"
      ? new Decimal(signals).dividedBy(mergedPullRequests)
      : null;

  return {
    asOf,
    truncated: options.truncated ?? false,
    revenueAvailable: inputs.revenue !== null,
    runs: runs.length,
    runsWithCost,
    acceptedRuns,
    mergedPullRequests,
    coverage,
    spend,
    costPerAcceptedTask: costMetric(runSpend, acceptedRuns),
    costPerMergedChange: costMetric(runSpend, mergedPullRequests),
    rework: {
      signals,
      mergedPullRequests,
      sample: mergedPullRequests,
      state: reworkState,
      ratio: reworkRatio,
    },
  };
}
