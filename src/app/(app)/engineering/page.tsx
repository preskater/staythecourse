import {
  Badge,
  Card,
  EmptyState,
  Notice,
  PageHeader,
  StatCard,
  TableShell,
  inputClass,
  submitClass,
  tdClass,
  thClass,
} from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requireUser } from "@/lib/auth/guard";
import { currentMonthKey, formatMonthLabel, isValidMonthKey, parseMonthKey } from "@/lib/dates";
import type { SearchParamsInput } from "@/lib/search-params";
import { hasModule } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import { ENGINEERING_FORMULAS, type EngineeringMetric } from "@/modules/integrations/engineering";
import { readEngineeringReport } from "@/modules/integrations/engineering.repository";
import { readWasteReport } from "@/modules/integrations/waste.repository";
import { WasteFindings } from "./waste-findings";

export const dynamic = "force-dynamic";

const STATE_LABELS: Record<EngineeringMetric["state"], string> = {
  ok: "À jour",
  partial: "Partiel",
  "no-data": "Aucune donnée",
  "not-connected": "Non connecté",
  hidden: "Masqué",
};

function MetricCell({ metric }: { metric: EngineeringMetric }) {
  if (metric.state === "ok" && metric.value !== null) {
    return <span className="tabular-nums">{metric.value}</span>;
  }

  return (
    <span className="flex flex-col gap-1">
      <Badge
        tone={
          metric.state === "partial" || metric.state === "not-connected" ? "warning" : "neutral"
        }
      >
        {STATE_LABELS[metric.state]}
      </Badge>
      <span className="text-xs text-zinc-500 dark:text-zinc-400">{metric.detail}</span>
    </span>
  );
}

/**
 * « Coûts d'ingénierie » — labour, AI, CI/CD, cloud/SaaS, waste and delivery unit
 * costs for one month (M14-07). Per currency, never converted; every figure states
 * its state and the formulas card repeats the definitions.
 *
 * Labour reads are skipped entirely without `read-internal-rates`: the confidential
 * query never runs for a role that may not see it.
 */
export default async function EngineeringPage({
  searchParams,
}: {
  searchParams: Promise<SearchParamsInput>;
}) {
  const params = await searchParams;
  const user = await requireUser();

  if (!hasModule(user.workspace, "development")) {
    return <ModuleDisabled moduleKey="development" workspace={user.workspace} />;
  }

  const requested = typeof params.month === "string" ? params.month : null;
  const monthKey = isValidMonthKey(requested) ? requested : currentMonthKey();
  const { year, month } = parseMonthKey(monthKey);
  const canReadLabour = hasPermission(user.workspace.role, "read-internal-rates");
  const agentsEnabled = hasModule(user.workspace, "agents");

  const [report, wasteReport] = await Promise.all([
    readEngineeringReport(user.workspace.id, monthKey, {
      includeLabour: canReadLabour,
      includeAgents: agentsEnabled,
    }),
    readWasteReport(user.workspace.id, monthKey, { includeAgents: agentsEnabled }),
  ]);

  const hasAnyData =
    report.currencies.length > 0 ||
    report.waste.length > 0 ||
    report.rework.length > 0 ||
    (report.acceptedTasks?.acceptedRuns ?? 0) > 0 ||
    report.deploymentCount > 0 ||
    (report.labour?.rows.length ?? 0) > 0 ||
    wasteReport.findings.some((finding) =>
      Object.values(finding.counts).some((value) => value > 0),
    );

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Coûts d'ingénierie"
        description={`Ce que la livraison coûte : main-d’œuvre, IA, CI/CD, cloud et SaaS, gaspillage et coûts unitaires — ${report.periodLabel}.`}
        actions={
          <form method="get" className="flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-zinc-500 dark:text-zinc-400">
              Mois
              <input type="month" name="month" defaultValue={monthKey} className={inputClass} />
            </label>
            <button type="submit" className={submitClass}>
              Afficher
            </button>
          </form>
        }
      />

      <Notice>
        Tous les montants sont par devise, sans conversion. Les catégories classent chaque
        entrée une seule fois : CI/CD, puis IA, puis cloud, puis SaaS, puis non classé.
        Les étiquettes <code>cloud</code> et <code>saas</code> portent la classification ;
        une entrée sans étiquette reste « non classé ».
      </Notice>

      {!canReadLabour ? (
        <Notice tone="warning">
          Les coûts de main-d’œuvre et les taux internes sont masqués : ils demandent la
          permission « taux internes », réservée au propriétaire.
        </Notice>
      ) : null}

      {report.truncated ? (
        <Notice tone="warning">
          Certaines lectures ont atteint leur borne : les chiffres sont partiels.
        </Notice>
      ) : null}

      {!hasAnyData ? (
        <EmptyState
          title="Aucune donnée d'ingénierie pour ce mois"
          description="Le grand livre, les runs CI et les temps suivis apparaîtront ici dès qu'ils existeront pour la période."
        />
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Devises" value={String(report.currencies.length)} />
            <StatCard label="Signaux de reprise" value={String(report.reworkSignalCount)} />
            <StatCard
              label="Runs acceptés"
              value={report.acceptedTasks ? String(report.acceptedTasks.acceptedRuns) : "—"}
            />
            <StatCard label="Déploiements" value={String(report.deploymentCount)} />
          </div>

          <Card
            title="Coûts par catégorie"
            description="Chaque entrée du grand livre est comptée une seule fois, par devise et pour le mois affiché."
          >
            {report.currencies.length === 0 ? (
              <EmptyState title="Aucune entrée au grand livre" />
            ) : (
              <TableShell caption="Coûts par catégorie et par devise">
                <thead>
                  <tr>
                    <th className={thClass}>Devise</th>
                    <th className={thClass}>Main-d’œuvre</th>
                    <th className={thClass}>IA</th>
                    <th className={thClass}>CI/CD</th>
                    <th className={thClass}>Cloud</th>
                    <th className={thClass}>SaaS</th>
                    <th className={thClass}>Non classé</th>
                    <th className={thClass}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {report.currencies.map((row) => (
                    <tr key={row.currency}>
                      <td className={`${tdClass} font-medium`}>{row.currency}</td>
                      <td className={tdClass}><MetricCell metric={row.labour} /></td>
                      <td className={tdClass}><MetricCell metric={row.ai} /></td>
                      <td className={tdClass}><MetricCell metric={row.ci} /></td>
                      <td className={tdClass}><MetricCell metric={row.cloud} /></td>
                      <td className={tdClass}><MetricCell metric={row.saas} /></td>
                      <td className={tdClass}><MetricCell metric={row.unclassified} /></td>
                      <td className={tdClass}><MetricCell metric={row.total} /></td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>

          <Card
            title="Main-d’œuvre"
            description="Minutes suivies × taux horaire interne du mois. Un mois sans taux laisse les minutes sans montant."
          >
            {report.labour === null ? (
              <EmptyState
                title="Coûts de main-d’œuvre masqués"
                description="La permission « taux internes » est requise."
              />
            ) : report.labour.rows.length === 0 ? (
              <EmptyState
                title="Aucune heure tarifée"
                description={
                  report.labour.unratedMinutes > 0
                    ? `${report.labour.unratedMinutes} minute(s) n'ont pas de taux interne pour ce mois.`
                    : undefined
                }
              />
            ) : (
              <TableShell caption="Coûts de main-d’œuvre par devise">
                <thead>
                  <tr>
                    <th className={thClass}>Devise</th>
                    <th className={thClass}>Minutes</th>
                    <th className={thClass}>Coût</th>
                  </tr>
                </thead>
                <tbody>
                  {report.labour.rows.map((row) => (
                    <tr key={row.currency}>
                      <td className={`${tdClass} font-medium`}>{row.currency}</td>
                      <td className={`${tdClass} tabular-nums`}>{row.minutes}</td>
                      <td className={tdClass}><MetricCell metric={row.amount} /></td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
            {report.labour && report.labour.unratedMinutes > 0 ? (
              <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
                {report.labour.unratedMinutes} minute(s) sans taux interne : montant inconnu, jamais zéro.
              </p>
            ) : null}
          </Card>

          <Card
            title="Gaspillage CI"
            description="Jobs en échec et jobs relancés, comptés une fois ; minutes facturables × tarif de la classe de runner."
          >
            {report.waste.length === 0 ? (
              <EmptyState
                title="Aucun gaspillage mesuré"
                description={
                  report.wasteUnknownRateJobs > 0
                    ? `${report.wasteUnknownRateJobs} job(s) sans tarif de runner : montant inconnu.`
                    : undefined
                }
              />
            ) : (
              <TableShell caption="Gaspillage CI par devise">
                <thead>
                  <tr>
                    <th className={thClass}>Devise</th>
                    <th className={thClass}>Jobs en échec</th>
                    <th className={thClass}>Jobs relancés</th>
                    <th className={thClass}>Montant</th>
                  </tr>
                </thead>
                <tbody>
                  {report.waste.map((row) => (
                    <tr key={row.currency}>
                      <td className={`${tdClass} font-medium`}>{row.currency}</td>
                      <td className={`${tdClass} tabular-nums`}>{row.failedJobs}</td>
                      <td className={`${tdClass} tabular-nums`}>{row.rerunJobs}</td>
                      <td className={tdClass}><MetricCell metric={row.amount} /></td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
            {report.waste.length > 0 && report.wasteUnknownRateJobs > 0 ? (
              <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
                {report.wasteUnknownRateJobs} job(s) sans tarif de runner : montant inconnu.
              </p>
            ) : null}
          </Card>

          <Card
            title="Reprise (agents)"
            description="Signaux distincts REVERT/DEFECT/ROLLBACK et coût des runs concernés, une fois par run."
          >
            {!agentsEnabled ? (
              <EmptyState title="Module Agents inactif" description="La reprise n'est pas suivie." />
            ) : report.reworkSignalCount === 0 ? (
              <EmptyState title="Aucun signal de reprise" />
            ) : report.rework.length === 0 ? (
              <EmptyState title="Aucun coût lié aux runs signalés" />
            ) : (
              <TableShell caption="Reprise par devise">
                <thead>
                  <tr>
                    <th className={thClass}>Devise</th>
                    <th className={thClass}>Signaux</th>
                    <th className={thClass}>Coût des runs</th>
                  </tr>
                </thead>
                <tbody>
                  {report.rework.map((row) => (
                    <tr key={row.currency}>
                      <td className={`${tdClass} font-medium`}>{row.currency}</td>
                      <td className={`${tdClass} tabular-nums`}>{row.signals}</td>
                      <td className={tdClass}><MetricCell metric={row.amount} /></td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>

          <WasteFindings report={wasteReport} />

          <Card
            title="Tâches acceptées et déploiements"
            description="Coût par run accepté et coût CI/CD par déploiement, par devise."
          >
            {report.acceptedTasks === null && report.deployments.length === 0 && report.deploymentCount === 0 ? (
              <EmptyState title="Aucun run accepté ni déploiement" />
            ) : (
              <div className="flex flex-col gap-6">
                {report.acceptedTasks ? (
                  <div>
                    <h3 className="mb-2 text-sm font-medium">Tâches acceptées</h3>
                    {report.acceptedTasks.rows.length === 0 ? (
                      <p className="text-sm text-zinc-500 dark:text-zinc-400">
                        {report.acceptedTasks.acceptedRuns} run(s) accepté(s), aucun coût lié.
                      </p>
                    ) : (
                      <TableShell caption="Coût par tâche acceptée">
                        <thead>
                          <tr>
                            <th className={thClass}>Devise</th>
                            <th className={thClass}>Runs acceptés</th>
                            <th className={thClass}>Coût total</th>
                            <th className={thClass}>Coût par run</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.acceptedTasks.rows.map((row) => (
                            <tr key={row.currency}>
                              <td className={`${tdClass} font-medium`}>{row.currency}</td>
                              <td className={`${tdClass} tabular-nums`}>{row.acceptedRuns}</td>
                              <td className={tdClass}><MetricCell metric={row.total} /></td>
                              <td className={tdClass}><MetricCell metric={row.perAccepted} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </TableShell>
                    )}
                  </div>
                ) : null}

                {report.deployments.length > 0 ? (
                  <div>
                    <h3 className="mb-2 text-sm font-medium">Déploiements</h3>
                    <TableShell caption="Coût par déploiement">
                      <thead>
                        <tr>
                          <th className={thClass}>Devise</th>
                          <th className={thClass}>Déploiements</th>
                          <th className={thClass}>Coût CI/CD</th>
                          <th className={thClass}>Coût par déploiement</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.deployments.map((row) => (
                          <tr key={row.currency}>
                            <td className={`${tdClass} font-medium`}>{row.currency}</td>
                            <td className={`${tdClass} tabular-nums`}>{row.deployments}</td>
                            <td className={tdClass}><MetricCell metric={row.ciCost} /></td>
                            <td className={tdClass}><MetricCell metric={row.perDeployment} /></td>
                          </tr>
                        ))}
                      </tbody>
                    </TableShell>
                  </div>
                ) : report.deploymentCount > 0 ? (
                  <p className="text-sm text-zinc-500 dark:text-zinc-400">
                    {report.deploymentCount} déploiement(s), aucun coût CI/CD rattaché à la
                    période.
                  </p>
                ) : null}
              </div>
            )}
          </Card>

          <Card
            title="Réconciliation du grand livre"
            description="Le total et la somme des catégories doivent être égaux ; une lecture tronquée rend l'état partiel."
          >
            {report.reconciliation.length === 0 ? (
              <EmptyState title="Aucune entrée à réconcilier" />
            ) : (
              <TableShell caption="Réconciliation par devise">
                <thead>
                  <tr>
                    <th className={thClass}>Devise</th>
                    <th className={thClass}>Total</th>
                    <th className={thClass}>Catégories</th>
                    <th className={thClass}>État</th>
                  </tr>
                </thead>
                <tbody>
                  {report.reconciliation.map((row) => (
                    <tr key={row.currency}>
                      <td className={`${tdClass} font-medium`}>{row.currency}</td>
                      <td className={`${tdClass} tabular-nums`}>{row.total}</td>
                      <td className={`${tdClass} tabular-nums`}>{row.categorised}</td>
                      <td className={tdClass}>
                        <Badge tone={row.state === "ok" ? "positive" : "warning"}>
                          {row.state === "ok" ? "Réconcilié" : "Partiel"}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>

          <Card title="Formules" description={`Période : ${formatMonthLabel(year, month)}.`}>
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              {Object.entries(ENGINEERING_FORMULAS).map(([key, formula]) => (
                <div key={key}>
                  <dt className="font-medium">{key}</dt>
                  <dd className="text-zinc-600 dark:text-zinc-400">{formula}</dd>
                </div>
              ))}
            </dl>
          </Card>
        </>
      )}
    </div>
  );
}
