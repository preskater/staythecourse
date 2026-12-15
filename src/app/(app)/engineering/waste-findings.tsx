import { Badge, Card, Notice } from "@/components/ui";
import {
  formatWasteAmount,
  type WasteFinding,
  type WasteFindingState,
  type WasteReport,
} from "@/modules/integrations/waste";

const STATE_META: Record<
  WasteFindingState,
  { label: string; tone: "neutral" | "positive" | "warning" }
> = {
  ok: { label: "À jour", tone: "positive" },
  "no-data": { label: "Aucune donnée", tone: "neutral" },
  partial: { label: "Partiel", tone: "warning" },
  "not-measurable": { label: "Non mesurable", tone: "warning" },
};

const COUNT_LABELS: Record<string, string> = {
  sourceRuns: "Runs sources de la période",
  failedRuns: "Runs en échec technique",
  abandonedRuns: "Runs abandonnés (CANCELLED / SUPERSEDED)",
  runsWithCost: "Runs avec coût lié",
  runsWithoutCost: "Runs sans coût lié",
  sourcePrs: "Pull requests sources (liées à un run)",
  repeatedPrs: "Pull requests avec ≥ 2 cycles de revue",
  truncatedPrs: "Pull requests aux revues tronquées",
  reviewCycles: "Cycles de revue (CHANGES_REQUESTED)",
  extraCycles: "Cycles au-delà du premier",
  reworkCommits: "Commits de reprise après la première revue",
  sourceJobs: "Jobs CI sources de la période",
  rerunJobs: "Jobs relancés (runAttempt > 1)",
  costedJobs: "Jobs relancés avec coût calculé",
  sourceCiRuns: "Exécutions CI sources de la période",
  cancelledRuns: "Exécutions annulées (cancelled / canceled)",
  supersededRuns: "Exécutions annulées suivies d'une autre exécution",
};

const UNKNOWN_LABELS: Record<string, string> = {
  reworkUnknownPrs: "PR à reprise non mesurable (commits tronqués ou première revue inconnue)",
  unknownDurationJobs: "Jobs relancés à durée inconnue",
  unknownRateJobs: "Jobs relancés sans tarif de runner applicable",
  cancelledWithoutLaterRun: "Exécutions annulées sans exécution ultérieure stockée",
};

function FindingCard({ finding }: { finding: WasteFinding }) {
  const meta = STATE_META[finding.state];
  const countEntries = Object.entries(finding.counts);
  const unknownEntries = Object.entries(finding.unknown).filter(([, value]) => value > 0);
  const hasCosts = finding.amounts.length > 0;
  const noCostReason =
    finding.kind === "FAILED_AGENT_RUNS" || finding.kind === "ABANDONED_WORK"
      ? finding.counts.runsWithCost === 0
        ? "Aucun coût lié aux runs retenus."
        : null
      : finding.kind === "CI_RERUNS" && finding.counts.costedJobs === 0
        ? "Aucun montant calculable : durée ou tarif de runner inconnu."
        : null;

  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium">{finding.label}</p>
        <Badge tone={meta.tone}>{meta.label}</Badge>
      </div>

      <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
        <span className="font-medium">Règle :</span> {finding.rule}
      </p>
      <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
        Fenêtre : {finding.window.monthKey} ({finding.window.from} →{" "}
        {finding.window.toExclusive}, fin exclue).
      </p>

      {countEntries.length > 0 ? (
        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4">
          {countEntries.map(([key, value]) => (
            <div key={key}>
              <dt className="text-zinc-500 dark:text-zinc-400">
                {COUNT_LABELS[key] ?? key}
              </dt>
              <dd className="tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {hasCosts ? (
        <p className="mt-3 text-xs text-zinc-600 dark:text-zinc-400">
          Coûts par devise :{" "}
          {finding.amounts
            .map((row) => `${formatWasteAmount(row)} (${row.currency})`)
            .join(" · ")}
        </p>
      ) : noCostReason ? (
        <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">{noCostReason}</p>
      ) : null}

      {unknownEntries.length > 0 ? (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
          Inconnus :{" "}
          {unknownEntries
            .map(([key, value]) => `${UNKNOWN_LABELS[key] ?? key} : ${value}`)
            .join(" · ")}
        </p>
      ) : null}

      <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">{finding.note}</p>
    </div>
  );
}

/**
 * Waste findings (M17-04): aggregate, neutral observations for one calendar month.
 * Each finding shows its rule, window, counts reconciling with the bounded source rows,
 * per-currency amounts and unknown/partial markers. No person-level attribution.
 */
export function WasteFindings({ report }: { report: WasteReport }) {
  return (
    <Card
      title={`Constats de gaspillage — ${report.periodLabel}`}
      description="Constats agrégés pour le mois affiché, sans jugement de personne ni attribution par auteur : chaque constat documente sa règle, sa fenêtre et ses échantillons, et ses totaux se réconcilient avec les runs et pipelines sources. Aucune devise n'est convertie ; une donnée manquante reste inconnue, jamais zéro."
    >
      {report.truncated ? (
        <div className="mb-4">
          <Notice tone="warning">
            Certaines lectures ont atteint leur borne : les constats concernés sont partiels.
          </Notice>
        </div>
      ) : null}
      {!report.agentsIncluded ? (
        <div className="mb-4">
          <Notice tone="info">
            Module Agents inactif : les constats portant sur les runs et revues d&apos;agents
            ne sont pas calculés.
          </Notice>
        </div>
      ) : null}

      <div className="flex flex-col gap-4">
        {report.findings.map((finding) => (
          <FindingCard key={finding.kind} finding={finding} />
        ))}
      </div>
    </Card>
  );
}
