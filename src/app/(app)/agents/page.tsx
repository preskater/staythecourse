import {
  Badge,
  Card,
  EmptyState,
  Notice,
  PageHeader,
  StatCard,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requireUser } from "@/lib/auth/guard";
import { hasModule } from "@/modules/catalog/catalog";
import {
  buildAgentPerformance,
  MAX_METRIC_RUNS,
  METRIC_STATE_LABELS,
  MIN_METRIC_SAMPLE,
  type AgentGroupMetrics,
  type CountMetric,
  type MetricState,
  type RateMetric,
} from "@/modules/agents/metrics";
import { getAgentCostCoverage } from "@/modules/agents/coverage.service";
import { readAgentPerformance } from "@/modules/agents/metrics.repository";
import { CostCoverageSection } from "./cost-coverage-section";

export const dynamic = "force-dynamic";

const STATE_TONES: Record<MetricState, "neutral" | "warning"> = {
  ok: "neutral",
  insufficient: "warning",
  "no-data": "neutral",
};

function MetricCell({ metric }: { metric: RateMetric }) {
  if (metric.state === "ok" && metric.value !== null) {
    return <span className="tabular-nums">{metric.value}</span>;
  }

  return (
    <span className="flex flex-col gap-1">
      <Badge tone={STATE_TONES[metric.state]}>{METRIC_STATE_LABELS[metric.state]}</Badge>
      <span className="text-xs text-zinc-500 dark:text-zinc-400">{metric.detail}</span>
    </span>
  );
}

function CountCell({ metric }: { metric: CountMetric }) {
  if (metric.state === "ok" && metric.value !== null) {
    return <span className="tabular-nums">{metric.value}</span>;
  }

  return (
    <span className="flex flex-col gap-1">
      <Badge tone={STATE_TONES[metric.state]}>{METRIC_STATE_LABELS[metric.state]}</Badge>
      <span className="text-xs text-zinc-500 dark:text-zinc-400">{metric.detail}</span>
    </span>
  );
}

function CostCell({ group }: { group: AgentGroupMetrics }) {
  if (group.costPerSuccess.length === 0) {
    return (
      <span className="text-xs text-zinc-500 dark:text-zinc-400">
        Aucun coût lié ({group.unknown.cost} run(s) sans coût).
      </span>
    );
  }

  return (
    <span className="flex flex-col gap-1">
      {group.costPerSuccess.map((cost) => (
        <MetricCell key={cost.currency} metric={cost} />
      ))}
    </span>
  );
}

function UnknownCell({ unknown }: { unknown: AgentGroupMetrics["unknown"] }) {
  const parts = [
    unknown.result > 0 ? `résultat ${unknown.result}` : null,
    unknown.outcome > 0 ? `acceptation ${unknown.outcome}` : null,
    unknown.cost > 0 ? `coût ${unknown.cost}` : null,
    unknown.duration > 0 ? `durée ${unknown.duration}` : null,
    unknown.retries > 0 ? `réessais ${unknown.retries}` : null,
  ].filter((part): part is string => part !== null);

  return parts.length > 0 ? (
    <span className="text-xs text-zinc-500 dark:text-zinc-400">{parts.join(" · ")}</span>
  ) : (
    <span className="text-xs text-zinc-500 dark:text-zinc-400">—</span>
  );
}

/**
 * « Agents » — performance of the stored runs (M13-05).
 *
 * Every figure comes from stored runs and their M13-04 links; a missing value is
 * shown as no data or an insufficient sample, never as zero. Pull requests are
 * reported once each: they are associated with runs, never attributed to one agent
 * or one run.
 */
export default async function AgentsPage() {
  const user = await requireUser();

  if (!hasModule(user.workspace, "agents")) {
    return <ModuleDisabled moduleKey="agents" workspace={user.workspace} />;
  }

  const [performance, coverage] = await Promise.all([
    readAgentPerformance(user.workspace.id),
    getAgentCostCoverage(user),
  ]);
  const report = buildAgentPerformance(performance);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Agents"
        description="Réussite, acceptation et coût des runs, comparés par agent, version et classe de tâche."
      />

      <Notice>
        Les liens vers une pull request indiquent une association, jamais une causalité : une pull
        request peut être liée à plusieurs runs et à plusieurs agents.
      </Notice>

      {report.truncated ? (
        <Notice tone="warning">
          Seuls les {MAX_METRIC_RUNS.toLocaleString("fr-FR")} runs les plus récemment ingérés sont
          pris en compte ; les chiffres sont partiels.
        </Notice>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Runs" value={String(report.runCount)} />
        <StatCard
          label="Runs classés"
          value={`${report.classifiedRuns}/${report.runCount}`}
          hint="Classe de tâche connue"
        />
        <StatCard label="Groupes agent · version · tâche" value={String(report.groupCount)} />
        <StatCard label="Pull requests liées" value={String(report.pullRequestCount)} />
      </div>

      {report.runCount === 0 ? (
        <EmptyState
          title="Aucun run d'agent enregistré"
          description="Les métriques apparaîtront dès que des runs auront été ingérés. Aucune donnée n'est inventée."
        />
      ) : (
        <>
          <Card
            title="Performance par agent, version et classe de tâche"
            description={`Taux et médianes calculés sur les runs connus ; en dessous de ${MIN_METRIC_SAMPLE} valeurs, la mesure est retenue.`}
          >
            <TableShell caption="Performance par agent, version et classe de tâche">
              <thead>
                <tr>
                  <th className={thClass}>Agent</th>
                  <th className={thClass}>Tâche</th>
                  <th className={thClass}>Runs</th>
                  <th className={thClass}>Réussite</th>
                  <th className={thClass}>Acceptation</th>
                  <th className={thClass}>Coût médian par réussite</th>
                  <th className={thClass}>Durée médiane</th>
                  <th className={thClass}>Réessais médians</th>
                  <th className={thClass}>Données inconnues</th>
                </tr>
              </thead>
              <tbody>
                {report.groups.map((group) => (
                  <tr key={`${group.agentId}-${group.version}-${group.taskType}`}>
                    <td className={tdClass}>
                      <span className="font-medium">{group.agentName}</span>
                      <span className="text-xs text-zinc-500 dark:text-zinc-400"> v{group.version}</span>
                    </td>
                    <td className={tdClass}>{group.taskTypeLabel}</td>
                    <td className={`${tdClass} tabular-nums`}>{group.runs}</td>
                    <td className={tdClass}>
                      <MetricCell metric={group.success} />
                    </td>
                    <td className={tdClass}>
                      <MetricCell metric={group.acceptance} />
                    </td>
                    <td className={tdClass}>
                      <CostCell group={group} />
                    </td>
                    <td className={tdClass}>
                      <MetricCell metric={group.duration} />
                    </td>
                    <td className={tdClass}>
                      <MetricCell metric={group.retries} />
                    </td>
                    <td className={tdClass}>
                      <UnknownCell unknown={group.unknown} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </Card>

          <Card
            title="Qualité par pull request"
            description="Une ligne par pull request liée ; les cycles de revue, les reprises et les défauts ne sont jamais attribués à un run ni à un agent."
          >
            {report.pullRequests.length === 0 ? (
              <EmptyState
                title="Aucune pull request liée"
                description="Les runs n'ont encore été rapprochés d'aucune pull request stockée."
              />
            ) : (
              <TableShell caption="Qualité par pull request">
                <thead>
                  <tr>
                    <th className={thClass}>Pull request</th>
                    <th className={thClass}>Agents concernés</th>
                    <th className={thClass}>Cycles de revue</th>
                    <th className={thClass}>Commits de reprise</th>
                    <th className={thClass}>Défauts associés</th>
                  </tr>
                </thead>
                <tbody>
                  {report.pullRequests.map((pullRequest) => (
                    <tr key={pullRequest.id}>
                      <td className={tdClass}>
                        <a
                          href={pullRequest.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium underline underline-offset-2"
                        >
                          {pullRequest.repository}#{pullRequest.number}
                        </a>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400">{pullRequest.title}</p>
                      </td>
                      <td className={tdClass}>
                        <ul className="flex flex-col gap-1 text-xs">
                          {pullRequest.groups.map((group) => (
                            <li key={group}>{group}</li>
                          ))}
                        </ul>
                      </td>
                      <td className={tdClass}>
                        <CountCell metric={pullRequest.reviewCycles} />
                      </td>
                      <td className={tdClass}>
                        <CountCell metric={pullRequest.reworkCommits} />
                      </td>
                      <td className={tdClass}>
                        <CountCell metric={pullRequest.defects} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>
        </>
      )}

      {report.unattachedDefects > 0 ? (
        <Notice tone="info">
          {report.unattachedDefects} défaut(s) associé(s) à des runs sans pull request liée ne
          figurent pas dans le tableau des pull requests.
        </Notice>
      ) : null}

      {coverage === null ? (
        <Card
          title="Couverture des coûts d'agents"
          description="Rapport entre le revenu reconnu des projets qui portent un coût d'agent et ce coût. Un ratio, rien de plus : aucune causalité, aucun retour sur investissement, aucun classement d'agents ni de personnes."
        >
          <Notice tone="warning">
            La couverture des coûts d&apos;agents est masquée : elle demande la permission « taux
            internes », réservée au propriétaire de l&apos;espace.
          </Notice>
        </Card>
      ) : (
        <CostCoverageSection coverage={coverage} />
      )}
    </div>
  );
}
