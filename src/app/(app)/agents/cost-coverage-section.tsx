import type Decimal from "decimal.js";
import { Badge, Card, EmptyState, Notice, TableShell, tdClass, thClass } from "@/components/ui";
import { assertCurrency, formatMoney } from "@/lib/money";
import {
  AGENT_COST_COVERAGE_FORMULAS,
  COST_COVERAGE_METRIC_LABELS,
  type AgentCostCoverageReport,
  type CurrencyCostMetric,
  type SampleState,
} from "@/modules/agents/coverage";
import type { AgentCostCoverageResult } from "@/modules/agents/coverage.service";
import { METRIC_STATE_LABELS, MIN_METRIC_SAMPLE } from "@/modules/agents/metrics";

/** Exact display: currencies outside the budget list still render honestly, never crash. */
function displayAmount(amount: Decimal, currency: string): string {
  try {
    return formatMoney({ amount, currency: assertCurrency(currency) });
  } catch {
    const code = currency.toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return `${amount.toFixed(2)} ${currency}`;
    try {
      return new Intl.NumberFormat("fr-FR", { style: "currency", currency: code }).format(
        amount.toNumber(),
      );
    } catch {
      return `${amount.toFixed(2)} ${code}`;
    }
  }
}

function formatRatio(ratio: Decimal): string {
  return `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 }).format(ratio.toNumber())} ×`;
}

function formatPercent(ratio: Decimal): string {
  return new Intl.NumberFormat("fr-FR", {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(ratio.toNumber());
}

function StateBadge({ state }: { state: SampleState }) {
  return (
    <Badge tone={state === "insufficient" ? "warning" : "neutral"}>
      {METRIC_STATE_LABELS[state]}
    </Badge>
  );
}

function sampleNote(sample: number): string {
  return sample > 0 && sample < MIN_METRIC_SAMPLE ? ` ; seuil de ${MIN_METRIC_SAMPLE}` : "";
}

function CostMetricCell({ metric }: { metric: CurrencyCostMetric }) {
  if (metric.state === "ok" && metric.value !== null) {
    return <span className="tabular-nums">{displayAmount(metric.value, metric.currency)}</span>;
  }
  return <StateBadge state={metric.state} />;
}

function CoverageTables({ report }: { report: AgentCostCoverageReport }) {
  if (report.coverage.length === 0) {
    return (
      <EmptyState
        title="Aucun coût d'agent attribué à un projet"
        description="Les coûts liés aux runs ne sont rattachés à aucun projet : la couverture n'est pas calculable. Le coût non attribué est affiché ci-dessous."
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <TableShell caption="Couverture des coûts d'agents par devise">
        <thead>
          <tr>
            <th scope="col" className={thClass}>Devise</th>
            <th scope="col" className={thClass}>Revenu reconnu</th>
            <th scope="col" className={thClass}>Coût d&apos;agent attribué</th>
            <th scope="col" className={thClass}>Couverture</th>
            <th scope="col" className={thClass}>Échantillon</th>
          </tr>
        </thead>
        <tbody>
          {report.coverage.map((row) => (
            <tr key={row.currency}>
              <td className={tdClass}>{row.currency}</td>
              <td className={`${tdClass} tabular-nums`}>
                {displayAmount(row.revenue, row.currency)}
              </td>
              <td className={`${tdClass} tabular-nums`}>
                {displayAmount(row.agentCost, row.currency)}
              </td>
              <td className={tdClass}>
                {row.state === "ok" && row.coverage !== null ? (
                  <span className="tabular-nums">{formatRatio(row.coverage)}</span>
                ) : (
                  <StateBadge state={row.state} />
                )}
              </td>
              <td className={tdClass}>
                {row.sample} projet{row.sample > 1 ? "s" : ""}
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  {sampleNote(row.sample)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </TableShell>

      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-medium">Détail par projet</h4>
        <TableShell caption="Couverture des coûts d'agents par projet">
          <thead>
            <tr>
              <th scope="col" className={thClass}>Projet</th>
              <th scope="col" className={thClass}>Devise</th>
              <th scope="col" className={thClass}>Revenu reconnu</th>
              <th scope="col" className={thClass}>Coût d&apos;agent attribué</th>
              <th scope="col" className={thClass}>Couverture</th>
            </tr>
          </thead>
          <tbody>
            {report.coverage.flatMap((currencyRow) =>
              currencyRow.projects.map((project) => (
                <tr key={`${currencyRow.currency}:${project.projectId}`}>
                  <td className={tdClass}>
                    {project.projectName ?? (
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">
                        Projet inconnu ({project.projectId})
                      </span>
                    )}
                  </td>
                  <td className={tdClass}>{project.currency}</td>
                  <td className={`${tdClass} tabular-nums`}>
                    {displayAmount(project.revenue, project.currency)}
                  </td>
                  <td className={`${tdClass} tabular-nums`}>
                    {displayAmount(project.agentCost, project.currency)}
                  </td>
                  <td className={tdClass}>
                    {project.coverage !== null ? (
                      <span className="tabular-nums">{formatRatio(project.coverage)}</span>
                    ) : (
                      <StateBadge state={currencyRow.state} />
                    )}
                  </td>
                </tr>
              )),
            )}
          </tbody>
        </TableShell>
      </div>
    </div>
  );
}

/**
 * « Couverture des coûts d'agents » (M15-04): coverage ratio, cost per accepted task,
 * cost per merged change and rework ratio, with their formulas and sample warnings.
 * Every label presents coverage as a ratio of project revenue to agent cost, never a
 * causal return on investment nor a per-agent ranking.
 */
export function CostCoverageSection({ coverage }: { coverage: AgentCostCoverageResult }) {
  const { report, revenueState } = coverage;

  return (
    <Card
      title="Couverture des coûts d'agents"
      description="Rapport entre le revenu reconnu des projets qui portent un coût d'agent et ce coût. Un ratio, rien de plus : aucune causalité, aucun retour sur investissement, aucun classement d'agents ni de personnes."
    >
      <Notice tone="info">
        La couverture est un <strong>ratio</strong> entre le revenu reconnu des projets et le coût
        d&apos;agent : jamais une causalité, jamais un retour sur investissement, jamais une part du
        revenu attribuée à un agent. Les formules exactes sont écrites à côté de chaque mesure.
      </Notice>

      {report.truncated ? (
        <Notice tone="warning">
          Seuls les runs les plus récemment ingérés sont pris en compte (borne de lecture) ; les
          chiffres sont partiels.
        </Notice>
      ) : null}

      <dl className="flex flex-col gap-2 text-sm">
        {(Object.keys(AGENT_COST_COVERAGE_FORMULAS) as (keyof typeof AGENT_COST_COVERAGE_FORMULAS)[]).map(
          (key) => (
            <div key={key}>
              <dt className="font-medium">{COST_COVERAGE_METRIC_LABELS[key]}</dt>
              <dd className="text-zinc-600 dark:text-zinc-400">{AGENT_COST_COVERAGE_FORMULAS[key]}</dd>
            </div>
          ),
        )}
      </dl>

      {revenueState === "module-inactive" ? (
        <Notice tone="info">
          Module Micro-entreprise inactif : le revenu des projets n&apos;est pas lu et la couverture
          n&apos;est pas calculable. Les autres mesures restent calculées.
        </Notice>
      ) : null}

      {revenueState === "too-large" ? (
        <Notice tone="warning">
          Trop de lignes pour calculer le revenu reconnu : la couverture est masquée plutôt que
          partielle. Les autres mesures restent calculées.
        </Notice>
      ) : null}

      {report.spend.length === 0 ? (
        <EmptyState
          title="Aucun coût d'agent lié"
          description="Aucune entrée du registre n'est reliée aux runs enregistrés ; les mesures apparaîtront dès qu'un coût existera."
        />
      ) : (
        <div className="flex flex-col gap-6">
          {revenueState === "ok" ? (
            <section className="flex flex-col gap-3">
              <h3 className="text-sm font-semibold">Couverture</h3>
              <CoverageTables report={report} />
            </section>
          ) : null}

          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold">Coût d&apos;agent par devise</h3>
            <TableShell caption="Coût d'agent lié aux runs par devise">
              <thead>
                <tr>
                  <th scope="col" className={thClass}>Devise</th>
                  <th scope="col" className={thClass}>Attribué à un projet</th>
                  <th scope="col" className={thClass}>Non attribué (hors couverture)</th>
                </tr>
              </thead>
              <tbody>
                {report.spend.map((row) => (
                  <tr key={row.currency}>
                    <td className={tdClass}>{row.currency}</td>
                    <td className={`${tdClass} tabular-nums`}>
                      {displayAmount(row.attributedCost, row.currency)}
                    </td>
                    <td className={`${tdClass} tabular-nums`}>
                      {displayAmount(row.unattributedCost, row.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Entrées du registre reliées aux runs, chacune comptée une fois. Le non attribué (reste
              sans projet) reste hors du ratio de couverture.
            </p>
          </section>

          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold">{COST_COVERAGE_METRIC_LABELS.costPerAcceptedTask}</h3>
            <TableShell caption="Coût par tâche acceptée, par devise">
              <thead>
                <tr>
                  <th scope="col" className={thClass}>Devise</th>
                  <th scope="col" className={thClass}>Dépense totale des runs</th>
                  <th scope="col" className={thClass}>Runs acceptés</th>
                  <th scope="col" className={thClass}>Coût par tâche acceptée</th>
                </tr>
              </thead>
              <tbody>
                {report.costPerAcceptedTask.map((metric) => (
                  <tr key={metric.currency}>
                    <td className={tdClass}>{metric.currency}</td>
                    <td className={`${tdClass} tabular-nums`}>
                      {displayAmount(metric.totalCost, metric.currency)}
                    </td>
                    <td className={tdClass}>
                      {metric.sample} run{metric.sample > 1 ? "s" : ""} accepté
                      {metric.sample > 1 ? "s" : ""}
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">
                        {sampleNote(metric.sample)}
                      </span>
                    </td>
                    <td className={tdClass}>
                      <CostMetricCell metric={metric} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </section>

          <section className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold">{COST_COVERAGE_METRIC_LABELS.costPerMergedChange}</h3>
            <TableShell caption="Coût par changement fusionné, par devise">
              <thead>
                <tr>
                  <th scope="col" className={thClass}>Devise</th>
                  <th scope="col" className={thClass}>Dépense totale des runs</th>
                  <th scope="col" className={thClass}>Pull requests fusionnées</th>
                  <th scope="col" className={thClass}>Coût par changement fusionné</th>
                </tr>
              </thead>
              <tbody>
                {report.costPerMergedChange.map((metric) => (
                  <tr key={metric.currency}>
                    <td className={tdClass}>{metric.currency}</td>
                    <td className={`${tdClass} tabular-nums`}>
                      {displayAmount(metric.totalCost, metric.currency)}
                    </td>
                    <td className={tdClass}>
                      {metric.sample} fusionnée{metric.sample > 1 ? "s" : ""}
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">
                        {sampleNote(metric.sample)}
                      </span>
                    </td>
                    <td className={tdClass}>
                      <CostMetricCell metric={metric} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">{COST_COVERAGE_METRIC_LABELS.reworkRatio}</h3>
            {report.rework.state === "ok" && report.rework.ratio !== null ? (
              <p className="text-sm">
                <span className="tabular-nums">
                  {formatRatio(report.rework.ratio)} ({formatPercent(report.rework.ratio)})
                </span>{" "}
                — {report.rework.signals} signal{report.rework.signals > 1 ? "x" : ""} distinct
                {report.rework.signals > 1 ? "s" : ""} pour {report.rework.mergedPullRequests} pull
                request{report.rework.mergedPullRequests > 1 ? "s" : ""} fusionnée
                {report.rework.mergedPullRequests > 1 ? "s" : ""}.
              </p>
            ) : (
              <p className="flex flex-wrap items-center gap-2 text-sm">
                <StateBadge state={report.rework.state} />
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  {report.rework.signals} signal{report.rework.signals > 1 ? "x" : ""} distinct
                  {report.rework.signals > 1 ? "s" : ""} · {report.rework.mergedPullRequests} pull
                  request{report.rework.mergedPullRequests > 1 ? "s" : ""} fusionnée
                  {report.rework.mergedPullRequests > 1 ? "s" : ""}
                  {sampleNote(report.rework.mergedPullRequests)}
                </span>
              </p>
            )}
          </section>
        </div>
      )}
    </Card>
  );
}
