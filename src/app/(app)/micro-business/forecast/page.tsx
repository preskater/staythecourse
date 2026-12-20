import type Decimal from "decimal.js";
import Link from "next/link";
import {
  Badge,
  Card,
  EmptyState,
  Notice,
  PageHeader,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requireUser } from "@/lib/auth/guard";
import { formatDateOnly, toDateOnlyString, todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { assertCurrency, formatMoney } from "@/lib/money";
import { hasModule } from "@/modules/catalog/catalog";
import { listProjects } from "@/modules/micro-business/repository";
import {
  BURN_WINDOW_DAYS,
  CURRENT_FORECAST_RULE_VERSION,
  FORECAST_RULE_DESCRIPTIONS,
  MIN_BURN_DAYS_WITH_DATA,
  REMAINING_STATE_LABELS,
  type ForecastResult,
  type ProjectForecast,
} from "@/modules/profitability/forecast";
import { ForecastInputTooLargeError } from "@/modules/profitability/forecast.repository";
import { getForecastAtCompletion } from "@/modules/profitability/forecast.service";
import { canReadProfitability } from "@/modules/profitability/service";
import { ProfitabilityInputTooLargeError } from "@/modules/profitability/repository";
import { EstimateForm, OverrideForm, RevokeOverrideButton } from "../forecast-forms";
import { MicroBusinessTabs } from "../micro-business-tabs";

export const dynamic = "force-dynamic";

const SEGMENT_LABELS: Record<string, string> = {
  actual: "Réalisé à date (observé)",
  remainingEstimate: "Reste à faire — estimé manuel (estimé)",
  remainingBurn: "Reste à faire — projection au rythme récent (estimé)",
  recurring: "Engagements récurrents (estimés)",
  override: "Surcharge manuelle du total",
  total: "Total calculé et total retenu",
};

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

function RemainingCell({ row }: { row: ProjectForecast }) {
  const { remaining } = row;

  if (remaining.state === "insufficient") {
    return (
      <span className="flex flex-col gap-1">
        <Badge tone="warning">{REMAINING_STATE_LABELS.insufficient}</Badge>
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          {remaining.reason === "no-end-date"
            ? "Date de fin du projet manquante : renseignez-la dans la fiche projet."
            : `Aucun estimé saisi et moins de ${MIN_BURN_DAYS_WITH_DATA} jours de coûts sur ${BURN_WINDOW_DAYS}.`}
        </span>
      </span>
    );
  }

  if (remaining.state === "complete") {
    return (
      <span className="flex flex-col gap-1">
        <span className="tabular-nums">{displayAmount(remaining.amount, row.currency)}</span>
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          {REMAINING_STATE_LABELS.complete} : date de fin atteinte.
        </span>
      </span>
    );
  }

  if (remaining.state === "estimate") {
    return (
      <span className="flex flex-col gap-1">
        <span className="tabular-nums">{displayAmount(remaining.amount, row.currency)}</span>
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          {REMAINING_STATE_LABELS.estimate} le {formatDateOnly(remaining.estimate.recordedOn)} —{" "}
          {remaining.estimate.rationale}
        </span>
      </span>
    );
  }

  return (
    <span className="flex flex-col gap-1">
      <span className="tabular-nums">{displayAmount(remaining.amount, row.currency)}</span>
      <span className="text-xs text-zinc-500 dark:text-zinc-400">
        {REMAINING_STATE_LABELS.burn} : {displayAmount(remaining.dailyBurn, row.currency)} / jour ×{" "}
        {remaining.remainingDays} jour{remaining.remainingDays > 1 ? "s" : ""} restant
        {remaining.remainingDays > 1 ? "s" : ""} ({remaining.daysWithData} jours de coûts sur{" "}
        {BURN_WINDOW_DAYS}).
      </span>
    </span>
  );
}

function ForecastTable({ result }: { result: ForecastResult }) {
  return (
    <TableShell caption="Coût final prévu par projet et devise">
      <thead>
        <tr>
          <th scope="col" className={thClass}>
            Projet
          </th>
          <th scope="col" className={thClass}>
            Devise
          </th>
          <th scope="col" className={thClass}>
            Réalisé à date (observé)
          </th>
          <th scope="col" className={thClass}>
            Reste à faire (estimé)
          </th>
          <th scope="col" className={thClass}>
            Récurrents (estimés)
          </th>
          <th scope="col" className={thClass}>
            Total calculé
          </th>
          <th scope="col" className={thClass}>
            Surcharge
          </th>
          <th scope="col" className={thClass}>
            Total retenu
          </th>
        </tr>
      </thead>
      <tbody>
        {result.projects.map((row) => (
          <tr key={`${row.currency}:${row.projectId}`}>
            <td className={tdClass}>
              {row.projectName === null ? (
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  Projet inconnu ({row.projectId})
                </span>
              ) : (
                <Link
                  href={`/micro-business/projects/${row.projectId}`}
                  className="underline-offset-2 hover:underline"
                >
                  {row.projectName}
                </Link>
              )}
            </td>
            <td className={tdClass}>{row.currency}</td>
            <td className={`${tdClass} tabular-nums`}>
              {displayAmount(row.actualToDate, row.currency)}
              <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                {row.endDate === null
                  ? "Date de fin inconnue"
                  : `Fin : ${formatDateOnly(row.endDate)}`}
              </span>
            </td>
            <td className={tdClass}>
              <RemainingCell row={row} />
            </td>
            <td className={tdClass}>
              <span className="tabular-nums">{displayAmount(row.recurring.total, row.currency)}</span>
              {row.recurring.subscriptions.greaterThan(0) ||
              row.recurring.businessExpenses.greaterThan(0) ? (
                <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                  dont abonnements {displayAmount(row.recurring.subscriptions, row.currency)} ·
                  charges {displayAmount(row.recurring.businessExpenses, row.currency)}
                </span>
              ) : null}
            </td>
            <td className={`${tdClass} tabular-nums`}>
              {row.computedTotal === null ? (
                <Badge tone="warning">Inconnu</Badge>
              ) : (
                displayAmount(row.computedTotal, row.currency)
              )}
            </td>
            <td className={tdClass}>
              {row.override === null ? (
                <span className="text-xs text-zinc-500 dark:text-zinc-400">—</span>
              ) : (
                <span className="flex flex-col items-start gap-1">
                  <span className="tabular-nums">{displayAmount(row.override.amount, row.currency)}</span>
                  <span className="text-xs text-zinc-500 dark:text-zinc-400">
                    Surcharge du {formatDateOnly(row.override.recordedOn)} — {row.override.rationale}
                  </span>
                  <RevokeOverrideButton overrideId={row.override.id} />
                </span>
              )}
            </td>
            <td className={`${tdClass} tabular-nums`}>
              {row.total === null ? (
                <Badge tone="warning">Inconnu</Badge>
              ) : (
                <span className="flex flex-col items-start gap-1">
                  <span>{displayAmount(row.total, row.currency)}</span>
                  {row.overridden ? <Badge>Surchargé</Badge> : null}
                </span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}

/**
 * « Coût final » — forecast at completion per project and currency (M15-02).
 *
 * Every figure states its method and its segments (observed ledger vs estimated);
 * missing data reads "données insuffisantes", never zero. A manual estimate or an
 * override carries a mandatory rationale, the actor and its date. There are no
 * confidential reads without `read-internal-rates`: the page shows the method only.
 */
export default async function ForecastPage() {
  const user = await requireUser();

  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const asOf = todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  const canRead = canReadProfitability(user);

  let result: ForecastResult | null = null;
  let incompleteMessage: string | null = null;
  if (canRead) {
    try {
      result = await getForecastAtCompletion(user, { asOf });
    } catch (error) {
      if (
        error instanceof ProfitabilityInputTooLargeError ||
        error instanceof ForecastInputTooLargeError
      ) {
        incompleteMessage =
          "Trop de lignes pour calculer un coût final exact : la prévision est masquée plutôt que partielle.";
      } else {
        throw error;
      }
    }
  }

  const projects = canRead
    ? (await listProjects(user.workspace.id)).map((project) => ({
        id: project.id,
        name: project.name,
        currency: project.currency,
      }))
    : [];
  const defaultDate = toDateOnlyString(asOf);
  const descriptions = FORECAST_RULE_DESCRIPTIONS[CURRENT_FORECAST_RULE_VERSION];

  return (
    <>
      <PageHeader
        title="Coût final"
        description={`Prévision du coût final de chaque projet à sa date de fin : réalisé du registre, reste à faire et engagements récurrents — arrêté au ${formatDateOnly(asOf)}, par devise, jamais converti.`}
      />

      <MicroBusinessTabs current="/micro-business/forecast" />

      <Card
        title="Méthode et hypothèses"
        description={`Règles de prévision ${CURRENT_FORECAST_RULE_VERSION}. Chaque nombre est séparé en part observée et parts estimées ; une donnée manquante reste inconnue, jamais zéro.`}
      >
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {Object.entries(descriptions).map(([key, text]) => (
            <li key={key}>
              <span className="font-medium">{SEGMENT_LABELS[key] ?? key} :</span> {text}
            </li>
          ))}
          <li>
            <span className="font-medium">Hypothèse de récurrence :</span> les engagements récurrents
            (renouvellements d&apos;abonnements et charges récurrentes) sont comptés jusqu&apos;à la
            date de fin du projet, et au plus {Math.round(3650 / 365)} ans après le jour d&apos;arrêté ;
            au-delà, la prévision est signalée partielle.
          </li>
        </ul>
      </Card>

      {!canRead ? (
        <Notice tone="warning">
          Le coût final, les taux internes et les surcharges sont masqués : ils demandent la
          permission « taux internes », réservée au propriétaire de l&apos;espace.
        </Notice>
      ) : null}

      {incompleteMessage ? <Notice tone="warning">{incompleteMessage}</Notice> : null}

      {result !== null && result.truncated ? (
        <Notice tone="warning">
          Une date de fin de projet dépasse l&apos;horizon de dix ans : la part récurrente est
          partielle.
        </Notice>
      ) : null}

      {result !== null ? (
        <>
          {result.currencies.length > 0 ? (
            <Card
              title="Engagements récurrents de l'activité"
              description="Occurrences à venir de la fenêtre, par devise : ce qui est réparti sur les projets et ce qui reste non réparti (aucun projet à revenu reconnu ne couvre l'échéance)."
            >
              <TableShell caption="Engagements récurrents par devise">
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>
                      Devise
                    </th>
                    <th scope="col" className={thClass}>
                      Total de la fenêtre
                    </th>
                    <th scope="col" className={thClass}>
                      Réparti sur les projets
                    </th>
                    <th scope="col" className={thClass}>
                      Non réparti
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {result.currencies.map((row) => (
                    <tr key={row.currency}>
                      <td className={tdClass}>{row.currency}</td>
                      <td className={`${tdClass} tabular-nums`}>
                        {displayAmount(row.total, row.currency)}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {displayAmount(row.allocated, row.currency)}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {displayAmount(row.unallocated, row.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            </Card>
          ) : null}

          <Card
            title="Coût final par projet"
            description="Un seul registre de coûts alimente le réalisé ; aucun montant n'est converti entre devises."
          >
            {result.projects.length === 0 ? (
              <EmptyState
                title="Aucune donnée de coût final"
                description="Les coûts du registre, les estimés saisis, les abonnements ou les charges récurrentes apparaîtront ici dès qu'il en existera pour un projet."
              />
            ) : (
              <ForecastTable result={result} />
            )}
          </Card>

          {canRead ? (
            <>
              <Card
                title="Enregistrer un estimé de reste à faire"
                description="Remplacé par le dernier estimé daté pour le même projet et la même devise. Utilisé avant toute projection au rythme récent."
              >
                {projects.length === 0 ? (
                  <EmptyState
                    title="Aucun projet"
                    description="Créez d'abord un projet dans l'espace micro-entreprise."
                  />
                ) : (
                  <EstimateForm projects={projects} defaultDate={defaultDate} />
                )}
              </Card>

              <Card
                title="Surcharger le coût final"
                description="Remplace le total calculé pour le projet et la devise ; le total calculé et ses segments restent affichés. Justification obligatoire, enregistrée avec son auteur et auditée."
              >
                {projects.length === 0 ? (
                  <EmptyState
                    title="Aucun projet"
                    description="Créez d'abord un projet dans l'espace micro-entreprise."
                  />
                ) : (
                  <OverrideForm projects={projects} defaultDate={defaultDate} />
                )}
              </Card>
            </>
          ) : null}
        </>
      ) : null}
    </>
  );
}
