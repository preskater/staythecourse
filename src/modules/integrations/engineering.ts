import Decimal from "decimal.js";
import { formatMonthLabel, monthRange } from "@/lib/dates";
import { assertCurrency, formatMoney, money } from "@/lib/money";
import { AI_PROVIDERS } from "./ai-adapter";
import type { CiMinuteRateInput } from "./actions-costs";
import type { ProviderCiJob } from "./domain";

/**
 * Engineering cost dashboard metrics (M14-07). Pure, no I/O.
 *
 * One calendar month, per currency, never converted. Each figure states its formula
 * and whether its data is complete. Missing rates leave the amount unknown while the
 * underlying minutes or counts stay visible; nothing is rendered as zero unless it is
 * a real zero.
 */

export type EngineeringMetricState = "ok" | "partial" | "no-data" | "not-connected" | "hidden";

export type EngineeringMetric = {
  state: EngineeringMetricState;
  value: string | null;
  detail: string;
};

export type EngineeringCiJob = ProviderCiJob & { connectionId: string };

export type LedgerEntryInput = {
  id: string;
  amount: Decimal.Value;
  currency: string;
  tags: readonly string[];
  sourceProvider: string | null;
  importKey: string | null;
};

export type LabourEntryInput = { spentOn: Date; minutes: number };
export type InternalRateInput = { year: number; month: number; hourlyRate: Decimal.Value; currency: string };
export type AcceptedRunInput = { outcome: string; costs: readonly { amount: Decimal.Value; currency: string }[] };
export type ReworkSignalInput = {
  kind: string;
  url: string;
  runId: string;
  runCosts: readonly { amount: Decimal.Value; currency: string }[];
};

export type CostCategory = "ai" | "ci" | "cloud" | "saas" | "unclassified";

export type EngineeringCurrencyRow = {
  currency: string;
  labour: EngineeringMetric;
  ai: EngineeringMetric;
  ci: EngineeringMetric;
  cloud: EngineeringMetric;
  saas: EngineeringMetric;
  unclassified: EngineeringMetric;
  total: EngineeringMetric;
};

export type LabourRow = { currency: string; minutes: number; amount: EngineeringMetric };
export type WasteRow = {
  currency: string;
  failedJobs: number;
  rerunJobs: number;
  unknownRateJobs: number;
  amount: EngineeringMetric;
};
export type ReworkRow = { currency: string; signals: number; amount: EngineeringMetric };
export type AcceptedRow = { currency: string; acceptedRuns: number; total: EngineeringMetric; perAccepted: EngineeringMetric };
export type DeploymentRow = { currency: string; deployments: number; ciCost: EngineeringMetric; perDeployment: EngineeringMetric };
export type ReconciliationRow = { currency: string; total: string; categorised: string; state: "ok" | "partial" };

export type EngineeringReport = {
  periodLabel: string;
  currencies: EngineeringCurrencyRow[];
  labour: { rows: LabourRow[]; unratedMinutes: number } | null;
  waste: WasteRow[];
  rework: ReworkRow[];
  acceptedTasks: { rows: AcceptedRow[]; acceptedRuns: number } | null;
  deployments: DeploymentRow[];
  deploymentCount: number;
  wasteUnknownRateJobs: number;
  reworkSignalCount: number;
  reconciliation: ReconciliationRow[];
  truncated: boolean;
};

export const ENGINEERING_FORMULAS = {
  labour: "minutes du mois ÷ 60 × taux horaire interne du même mois",
  ai: "somme des entrées du grand livre classées IA (fournisseur IA ou étiquette ai)",
  ci: "somme des entrées dérivées de CI/CD (importKey ci-usage: ou étiquette ci)",
  cloud: "somme des entrées étiquetées cloud",
  saas: "somme des entrées étiquetées saas",
  total: "somme du grand livre sur la période, par devise",
  waste: "jobs en échec ou relancés × minutes facturables × tarif de la classe de runner",
  rework: "signaux REVERT/DEFECT/ROLLBACK distincts et coût des runs associés",
  accepted: "coût lié aux runs acceptés ÷ nombre de runs acceptés",
  deployment: "coût CI/CD de la période ÷ nombre de déploiements",
} as const;

function empty(state: EngineeringMetricState, detail: string): EngineeringMetric {
  return { state, value: null, detail };
}

function amountMetric(value: Decimal | null, currency: string, detail: string): EngineeringMetric {
  if (value === null) return empty("no-data", detail);
  return { state: "ok", value: formatMoney(money(value, assertCurrency(currency))), detail };
}

function addTo(map: Map<string, Decimal>, currency: string, amount: Decimal.Value): void {
  map.set(currency, (map.get(currency) ?? new Decimal(0)).plus(new Decimal(amount.toString())));
}

/** One entry belongs to exactly one category, in this priority order. */
export function classifyLedgerEntry(entry: Pick<LedgerEntryInput, "tags" | "sourceProvider" | "importKey">): CostCategory {
  const tags = entry.tags.map((tag) => tag.toLowerCase());
  if (entry.importKey?.startsWith("ci-usage:") || tags.includes("ci")) return "ci";

  const provider = entry.sourceProvider?.toUpperCase();
  if ((provider && (AI_PROVIDERS as readonly string[]).includes(provider)) || tags.includes("ai")) return "ai";
  if (tags.includes("cloud")) return "cloud";
  if (tags.includes("saas")) return "saas";
  return "unclassified";
}

function monthKeyOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function rateForJob(
  rates: readonly CiMinuteRateInput[],
  job: EngineeringCiJob,
  periodEnd: Date,
): CiMinuteRateInput | null {
  if (!job.runnerClass || !job.runnerKind) return null;
  return (
    rates
      .filter(
        (rate) =>
          (!rate.connectionId || rate.connectionId === job.connectionId) &&
          rate.runnerClass === job.runnerClass &&
          rate.kind === job.runnerKind &&
          rate.effectiveFrom.getTime() <= periodEnd.getTime(),
      )
      .sort((left, right) => right.effectiveFrom.getTime() - left.effectiveFrom.getTime())[0] ?? null
  );
}

function jobMinutes(job: ProviderCiJob): number | null {
  if (!job.startedAt || !job.completedAt) return null;
  const seconds = Math.max(0, (job.completedAt.getTime() - job.startedAt.getTime()) / 1000);
  const minutes = Math.ceil(seconds / 60);
  return minutes > 0 ? minutes : null;
}

function isFailed(job: ProviderCiJob): boolean {
  return job.conclusion === "failed" || job.conclusion === "cancelled" || job.conclusion === "canceled";
}

export function buildEngineeringReport(input: {
  monthKey: string;
  ledger: readonly LedgerEntryInput[];
  labour: { entries: readonly LabourEntryInput[]; rates: readonly InternalRateInput[] } | null;
  ciJobs: readonly EngineeringCiJob[];
  ciRates: readonly CiMinuteRateInput[];
  deployments: number;
  acceptedRuns: readonly AcceptedRunInput[];
  reworkSignals: readonly ReworkSignalInput[];
  truncated: boolean;
}): EngineeringReport {
  const month = monthRange(
    Number(input.monthKey.slice(0, 4)),
    Number(input.monthKey.slice(5, 7)),
  );
  const periodEnd = month.end;

  // Ledger categories, each entry counted once.
  const categories = new Map<CostCategory, Map<string, Decimal>>([
    ["ai", new Map()],
    ["ci", new Map()],
    ["cloud", new Map()],
    ["saas", new Map()],
    ["unclassified", new Map()],
  ]);
  const totals = new Map<string, Decimal>();
  for (const entry of input.ledger) {
    addTo(categories.get(classifyLedgerEntry(entry))!, entry.currency, entry.amount);
    addTo(totals, entry.currency, entry.amount);
  }

  const currencies = [...new Set([...totals.keys(), ...(input.labour?.rates.map((rate) => rate.currency) ?? [])])]
    .sort((left, right) => left.localeCompare(right));

  const labourRows: LabourRow[] = [];
  let unratedMinutes = 0;
  if (input.labour) {
    const amounts = new Map<string, Decimal>();
    const minutesByCurrency = new Map<string, number>();
    const ratesByMonth = new Map(
      input.labour.rates.map((rate) => [`${rate.year}-${String(rate.month).padStart(2, "0")}`, rate]),
    );

    for (const entry of input.labour.entries) {
      const rate = ratesByMonth.get(monthKeyOf(entry.spentOn));
      if (!rate) {
        unratedMinutes += entry.minutes;
        continue;
      }
      const hours = new Decimal(entry.minutes).dividedBy(60);
      addTo(amounts, rate.currency, hours.times(new Decimal(rate.hourlyRate.toString())));
      minutesByCurrency.set(rate.currency, (minutesByCurrency.get(rate.currency) ?? 0) + entry.minutes);
    }

    for (const [currency, amount] of [...amounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      labourRows.push({
        currency,
        minutes: minutesByCurrency.get(currency) ?? 0,
        amount: amountMetric(amount, currency, "Taux horaire interne du mois."),
      });
    }
  }

  const currencyRows = currencies.map((currency) => {
    const metric = (category: CostCategory): EngineeringMetric => {
      const value = categories.get(category)!.get(currency);
      return value
        ? amountMetric(value, currency, "Entrées du grand livre de la période.")
        : empty("no-data", "Aucune entrée dans cette catégorie.");
    };
    const labour = input.labour
      ? labourRows.find((row) => row.currency === currency)?.amount ??
        empty("no-data", "Aucune heure tarifée dans cette devise.")
      : empty("hidden", "Droits insuffisants pour les coûts de main-d’œuvre.");
    const total = totals.get(currency);
    return {
      currency,
      labour,
      ai: metric("ai"),
      ci: metric("ci"),
      cloud: metric("cloud"),
      saas: metric("saas"),
      unclassified: metric("unclassified"),
      total: total
        ? amountMetric(total, currency, "Somme du grand livre ; les catégories se répartissent chaque entrée une fois.")
        : empty("no-data", "Aucune entrée."),
    };
  });

  // Waste: union of failed and rerun jobs, so one job is costed once.
  const waste = new Map<
    string,
    { amount: Decimal; failedJobs: number; rerunJobs: number; unknownRateJobs: number }
  >();
  let wasteUnknownRateJobs = 0;
  for (const job of input.ciJobs) {
    const failed = isFailed(job);
    const rerun = job.runAttempt > 1;
    if (!failed && !rerun) continue;

    const minutes = jobMinutes(job);
    const rate = rateForJob(input.ciRates, job, periodEnd);
    if (!minutes || !rate) {
      wasteUnknownRateJobs += 1;
      continue;
    }

    const currency = rate.currency;
    const row = waste.get(currency) ?? { amount: new Decimal(0), failedJobs: 0, rerunJobs: 0, unknownRateJobs: 0 };
    row.amount = row.amount.plus(
      new Decimal(rate.amountPerMinute.toString()).times(minutes).times(new Decimal(rate.factor.toString())),
    );
    if (failed) row.failedJobs += 1;
    if (rerun) row.rerunJobs += 1;
    waste.set(currency, row);
  }
  const wasteRows: WasteRow[] = [...waste.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, row]) => ({
      currency,
      failedJobs: row.failedJobs,
      rerunJobs: row.rerunJobs,
      unknownRateJobs: row.unknownRateJobs,
      amount: amountMetric(row.amount, currency, "Minutes facturables × tarif de la classe de runner."),
    }));

  // Rework: distinct signals, costs of each run counted once.
  const signals = new Map<string, ReworkSignalInput>();
  for (const signal of input.reworkSignals) signals.set(`${signal.kind}\n${signal.url}`, signal);
  const reworkAmounts = new Map<string, Decimal>();
  const seenRuns = new Set<string>();
  for (const signal of signals.values()) {
    if (seenRuns.has(signal.runId)) continue;
    seenRuns.add(signal.runId);
    for (const cost of signal.runCosts) addTo(reworkAmounts, cost.currency, cost.amount);
  }
  const reworkRows: ReworkRow[] = [...reworkAmounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({
      currency,
      signals: signals.size,
      amount: amountMetric(amount, currency, "Coût des runs portant au moins un signal."),
    }));

  // Accepted tasks.
  const accepted = input.acceptedRuns.filter((run) => run.outcome === "ACCEPTED");
  const acceptedAmounts = new Map<string, Decimal>();
  for (const run of accepted) {
    for (const cost of run.costs) addTo(acceptedAmounts, cost.currency, cost.amount);
  }
  const acceptedRows: AcceptedRow[] = [...acceptedAmounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({
      currency,
      acceptedRuns: accepted.length,
      total: amountMetric(amount, currency, "Coût lié aux runs acceptés."),
      perAccepted: amountMetric(
        accepted.length > 0 ? amount.dividedBy(accepted.length) : null,
        currency,
        "Coût total de la devise ÷ runs acceptés.",
      ),
    }));

  // Deployment cost uses the CI/CD category of the same period.
  const deploymentRows: DeploymentRow[] = [...(categories.get("ci") ?? new Map())]
    .filter(([, amount]) => amount.greaterThan(0))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({
      currency,
      deployments: input.deployments,
      ciCost: amountMetric(amount, currency, "Coût CI/CD de la période."),
      perDeployment: amountMetric(
        input.deployments > 0 ? amount.dividedBy(input.deployments) : null,
        currency,
        "Coût CI/CD ÷ déploiements.",
      ),
    }));

  const reconciliation: ReconciliationRow[] = currencyRows.map((row) => {
    const sum = (["ai", "ci", "cloud", "saas", "unclassified"] as const).reduce(
      (total, category) => {
        const value = categories.get(category)!.get(row.currency);
        return value ? total.plus(value) : total;
      },
      new Decimal(0),
    );
    const total = totals.get(row.currency) ?? new Decimal(0);
    return {
      currency: row.currency,
      total: formatMoney(money(total, assertCurrency(row.currency))),
      categorised: formatMoney(money(sum, assertCurrency(row.currency))),
      state: sum.equals(total) && !input.truncated ? "ok" : "partial",
    };
  });

  return {
    periodLabel: formatMonthLabel(month.year, month.month),
    currencies: currencyRows,
    labour: input.labour ? { rows: labourRows, unratedMinutes } : null,
    waste: wasteRows,
    rework: reworkRows,
    acceptedTasks: accepted.length > 0 ? { rows: acceptedRows, acceptedRuns: accepted.length } : null,
    deployments: deploymentRows,
    deploymentCount: input.deployments,
    wasteUnknownRateJobs,
    reworkSignalCount: signals.size,
    reconciliation,
    truncated: input.truncated,
  };
}
