import type Decimal from "decimal.js";
import Link from "next/link";
import { Fragment } from "react";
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
import { formatDateOnly, todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { readSearchParam, type SearchParamsInput } from "@/lib/search-params";
import { hasModule } from "@/modules/catalog/catalog";
import {
  FORECAST_BUCKETS,
  FORECAST_HORIZON_DAYS,
  MIN_DELAY_HISTORY_SAMPLES,
  FORECAST_SCENARIO_LABELS,
  SCENARIO_DESCRIPTIONS,
  computeCashForecast,
  parseForecastParams,
  type DelaySource,
  type ForecastBucketTotals,
  type ForecastCategory,
  type ForecastLine,
  type ForecastParamName,
} from "@/modules/micro-business/cash-forecast";
import { loadCashForecastData } from "@/modules/micro-business/cash-forecast.repository";
import { MicroBusinessTabs } from "../micro-business-tabs";

export const dynamic = "force-dynamic";

const CATEGORY_LABELS: Record<ForecastCategory, string> = {
  RECEIVABLE_MANUAL: "Facture manuelle",
  RECEIVABLE_IMPORTED: "Facture importée",
  SIGNED_WORK: "Travail signé (devis accepté)",
  EXPENSE: "Charge récurrente",
  OBLIGATION: "Obligation",
  RESERVE: "Enveloppe de réserve",
};

const SOURCE_LABELS: Record<DelaySource, string> = {
  configured: "saisi dans l'URL",
  history: "observé sur l'historique",
  default: "valeur par défaut (historique insuffisant)",
};

const PARAM_LABELS: Record<ForecastParamName, string> = {
  term: "délai du travail signé",
  base: "délai de base",
  worst: "délai le plus défavorable",
};

function moneyText(amount: Decimal, currency: string): string {
  return `${amount.toFixed()} ${currency}`;
}

function availableText(amount: Decimal, currency: string, available: boolean): string {
  return available ? moneyText(amount, currency) : "—";
}

function bucketCell(
  bucket: Pick<
    ForecastBucketTotals,
    "constatedInflow" | "estimatedInflow" | "estimatedOutflow" | "net"
  >,
  currency: string,
  flags: { receivables: boolean; signedWork: boolean; expenses: boolean },
) {
  return (
    <>
      <td className={tdClass}>{availableText(bucket.constatedInflow, currency, flags.receivables)}</td>
      <td className={tdClass}>{availableText(bucket.estimatedInflow, currency, flags.signedWork)}</td>
      <td className={tdClass}>{availableText(bucket.estimatedOutflow, currency, flags.expenses)}</td>
      <td className={tdClass}>{moneyText(bucket.net, currency)}</td>
    </>
  );
}

function beyondHorizonText(
  beyond: {
    count: number;
    constatedInflow: Decimal;
    estimatedInflow: Decimal;
    estimatedOutflow: Decimal;
  },
  currency: string,
): string {
  const parts: string[] = [];
  if (beyond.constatedInflow.greaterThan(0)) {
    parts.push(`${beyond.constatedInflow.toFixed()} ${currency} constaté`);
  }
  if (beyond.estimatedInflow.greaterThan(0)) {
    parts.push(`${beyond.estimatedInflow.toFixed()} ${currency} estimé`);
  }
  if (beyond.estimatedOutflow.greaterThan(0)) {
    parts.push(`${beyond.estimatedOutflow.toFixed()} ${currency} de sortie`);
  }
  const detail = parts.length > 0 ? ` (${parts.join(" · ")})` : "";
  return `Hors horizon (au-delà de J${FORECAST_HORIZON_DAYS - 1}), non inclus : ${beyond.count} mouvement(s)${detail}.`;
}

function detailLine(line: ForecastLine): string {
  const bucketLabel = line.bucket
    ? FORECAST_BUCKETS.find((bucket) => bucket.key === line.bucket)?.label ?? ""
    : "Hors horizon";
  return bucketLabel;
}

/** « Trésorerie » — 30/60/90-day business cash forecast (M16-04). */
export default async function TreasuryPage({
  searchParams,
}: {
  searchParams: Promise<SearchParamsInput>;
}) {
  const user = await requireUser();
  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const params = await searchParams;
  const raw = {
    term: readSearchParam(params, "term") ?? null,
    base: readSearchParam(params, "base") ?? null,
    worst: readSearchParam(params, "worst") ?? null,
  };
  const parsed = parseForecastParams(raw);
  const timeZone = publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE;
  const asOf = todayDateOnly(timeZone);
  const data = await loadCashForecastData(user.workspace.id, { asOf, timeZone });
  const forecast = computeCashForecast(data, parsed.overrides);
  const assumptions = forecast.assumptions;
  const history = assumptions.history;
  const hasAnyData = forecast.currencies.length > 0 || forecast.unplaced.length > 0;
  const resetNeeded = raw.term !== null || raw.base !== null || raw.worst !== null;

  return (
    <>
      <PageHeader
        title="Trésorerie"
        description="Prévision d'encaissements et de décaissements à 30, 60 et 90 jours, en trois fenêtres de 30 jours, par devise et sans conversion. Les créances facturées sont constatées ; le travail signé, les charges, obligations et réserves sont estimés. Aucun solde bancaire n'est lu : la vue part des factures, devis et charges enregistrés."
      />
      <MicroBusinessTabs current="/micro-business/treasury" />

      {parsed.ignored.length > 0 ? (
        <Notice tone="warning">
          Hypothèses ignorées car invalides :{" "}
          {parsed.ignored.map((name) => PARAM_LABELS[name]).join(", ")}. Les valeurs par
          défaut ou l&apos;historique s&apos;appliquent à leur place.
        </Notice>
      ) : null}

      {forecast.flags.manualReceivables && forecast.flags.importedReceivables ? (
        <Notice tone="warning">
          Des factures saisies manuellement et des factures importées de Stripe coexistent.
          La même facture présente dans les deux sources peut être comptée deux fois.
        </Notice>
      ) : null}

      {forecast.flags.signedQuotes ? (
        <Notice tone="warning">
          Un devis accepté déjà facturé peut apparaître à la fois comme travail signé et
          comme créance : aucun lien devis → facture n&apos;est enregistré. Le pire scénario
          exclut tout le travail signé.
        </Notice>
      ) : null}

      {hasAnyData ? (
        <Card
          title="Hypothèses"
          description="Les mêmes entrées sont utilisées dans les trois scénarios ; seuls le délai d'encaissement des factures et la prise en compte du travail signé changent. Les montants des charges et réserves sont des estimations de planification."
        >
          <div className="flex flex-col gap-4">
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="font-medium">Date de référence</dt>
                <dd>{formatDateOnly(asOf)}</dd>
              </div>
              <div>
                <dt className="font-medium">Fenêtres</dt>
                <dd>
                  {FORECAST_BUCKETS.map((bucket) => bucket.label).join(" · ")} (jours depuis la
                  date de référence, fin exclue ; {FORECAST_HORIZON_DAYS} jours au total)
                </dd>
              </div>
              <div>
                <dt className="font-medium">Travail signé</dt>
                <dd>
                  Devis acceptés, montant TTC, encaissement attendu à la date d&apos;émission
                  + {assumptions.signedTermDays} jour(s). Inclus dans le meilleur et le
                  scénario de base, exclu du pire.
                </dd>
              </div>
              <div>
                <dt className="font-medium">Délai de base</dt>
                <dd>
                  {assumptions.baseDelayDays} jour(s) après l&apos;échéance des factures —{" "}
                  {SOURCE_LABELS[assumptions.baseDelaySource]}.
                </dd>
              </div>
              <div>
                <dt className="font-medium">Délai le plus défavorable</dt>
                <dd>
                  {assumptions.worstDelayDays} jour(s) après l&apos;échéance des factures —{" "}
                  {SOURCE_LABELS[assumptions.worstDelaySource]}.
                </dd>
              </div>
              <div>
                <dt className="font-medium">Historique de paiement</dt>
                <dd>
                  {history.sufficient
                    ? `${history.sampleCount} facture(s) manuelle(s) soldée(s) : retard moyen ${history.meanDelayDays} j, maximum ${history.maxDelayDays} j (minimum ${MIN_DELAY_HISTORY_SAMPLES} requises pour l'utiliser).`
                    : `Historique insuffisant : ${history.sampleCount}/${MIN_DELAY_HISTORY_SAMPLES} facture(s) manuelle(s) soldée(s) requises. Les délais par défaut s'appliquent.`}
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                    Seules les factures manuelles entièrement encaissées mesurent un retard ;
                    les paiements Stripe ne sont pas rattachés aux factures.
                  </span>
                </dd>
              </div>
            </dl>

            <ul className="space-y-1 text-sm">
              {(Object.keys(SCENARIO_DESCRIPTIONS) as (keyof typeof SCENARIO_DESCRIPTIONS)[]).map(
                (scenario) => (
                  <li key={scenario}>
                    <span className="font-medium">{FORECAST_SCENARIO_LABELS[scenario]} :</span>{" "}
                    {SCENARIO_DESCRIPTIONS[scenario]}
                  </li>
                ),
              )}
              <li>
                <span className="font-medium">Charges, obligations et réserves :</span> échéances
                récurrentes identiques dans les trois scénarios (montants estimés).
              </li>
            </ul>

            <form
              method="get"
              action="/micro-business/treasury"
              className="flex flex-wrap items-end gap-3"
            >
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Délai travail signé (jours)</span>
                <input
                  type="number"
                  name="term"
                  min={0}
                  max={365}
                  step={1}
                  defaultValue={assumptions.signedTermDays}
                  className="w-28 rounded-md border border-zinc-300 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Délai de base (jours)</span>
                <input
                  type="number"
                  name="base"
                  min={0}
                  max={365}
                  step={1}
                  defaultValue={assumptions.baseDelayDays}
                  className="w-28 rounded-md border border-zinc-300 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Délai le plus défavorable (jours)</span>
                <input
                  type="number"
                  name="worst"
                  min={0}
                  max={365}
                  step={1}
                  defaultValue={assumptions.worstDelayDays}
                  className="w-28 rounded-md border border-zinc-300 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                />
              </label>
              <button
                type="submit"
                className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
              >
                Recalculer
              </button>
              {resetNeeded ? (
                <Link href="/micro-business/treasury" className="text-sm underline">
                  Réinitialiser les hypothèses
                </Link>
              ) : null}
            </form>
          </div>
        </Card>
      ) : null}

      {forecast.unplaced.length > 0 ? (
        <Card
          title="Factures sans échéance"
          description="Factures importées dont le fournisseur n'a pas donné d'échéance : elles sont connues mais ne peuvent pas être placées dans une fenêtre. Elles restent visibles ici."
        >
          <TableShell caption="Factures sans échéance">
            <thead>
              <tr>
                <th scope="col" className={thClass}>Document</th>
                <th scope="col" className={thClass}>Origine</th>
                <th scope="col" className={thClass}>Montant</th>
              </tr>
            </thead>
            <tbody>
              {forecast.unplaced.map((item) => (
                <tr key={item.id}>
                  <td className={tdClass}>{item.label}</td>
                  <td className={tdClass}>
                    {item.source === "MANUAL" ? "Manuelle" : "Importée"}
                  </td>
                  <td className={tdClass}>{moneyText(item.amount, item.currency)}</td>
                </tr>
              ))}
            </tbody>
          </TableShell>
        </Card>
      ) : null}

      {!hasAnyData ? (
        <Card title="Prévisionnel de trésorerie">
          <EmptyState
            title="Aucune donnée à prévoir"
            description="Ajoutez des factures en attente, des devis acceptés ou des charges récurrentes pour obtenir les vues à 30, 60 et 90 jours. Aucun chiffre n'est affiché sans donnée."
          />
        </Card>
      ) : null}

      {forecast.currencies.map((item) => {
        const base = item.scenarios.find((scenario) => scenario.scenario === "BASE")!;
        const flagsFor = (scenarioName: string) => ({
          receivables: item.hasReceivables,
          signedWork: item.hasSignedWork && scenarioName !== "WORST",
          expenses: item.hasExpenses,
        });

        return (
          <Card
            key={item.currency}
            title={`Trésorerie en ${item.currency}`}
            description="Montants exacts dans la devise, sans conversion. Les créances constatées sont les montants encore dus des factures ; le travail signé, les charges, obligations et réserves sont estimés."
          >
            <div className="flex flex-col gap-4">
              <TableShell caption={`Synthèse prévisionnelle en ${item.currency}`}>
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>Scénario</th>
                    <th scope="col" className={thClass}>Période</th>
                    <th scope="col" className={thClass}>Encaissements constatés</th>
                    <th scope="col" className={thClass}>Encaissements estimés</th>
                    <th scope="col" className={thClass}>Décaissements estimés</th>
                    <th scope="col" className={thClass}>Solde net</th>
                  </tr>
                </thead>
                <tbody>
                  {item.scenarios.map((scenario) => {
                    const flags = flagsFor(scenario.scenario);
                    return (
                      <Fragment key={scenario.scenario}>
                        {scenario.buckets.map((bucket, index) => (
                          <tr key={bucket.bucket}>
                            {index === 0 ? (
                              <td rowSpan={4} className={tdClass}>
                                {FORECAST_SCENARIO_LABELS[scenario.scenario]}
                              </td>
                            ) : null}
                            <td className={tdClass}>{bucket.label}</td>
                            {bucketCell(bucket, item.currency, flags)}
                          </tr>
                        ))}
                        <tr>
                          <td className={tdClass}>Total J0–J89</td>
                          {bucketCell(scenario.total, item.currency, flags)}
                        </tr>
                      </Fragment>
                    );
                  })}
                </tbody>
              </TableShell>

              {item.scenarios.map((scenario) =>
                scenario.total.beyondHorizon.count > 0 ? (
                  <Notice key={scenario.scenario} tone="info">
                    {FORECAST_SCENARIO_LABELS[scenario.scenario]} —{" "}
                    {beyondHorizonText(scenario.total.beyondHorizon, item.currency)}
                  </Notice>
                ) : null,
              )}

              <div>
                <h3 className="mb-2 text-sm font-semibold">Détail du scénario de base</h3>
                {base.lines.length === 0 ? (
                  <EmptyState
                    title="Aucun mouvement dans ce scénario"
                    description="Les entrées de cette devise ne produisent aucun mouvement dans cette fenêtre."
                  />
                ) : (
                  <TableShell caption={`Mouvements du scénario de base en ${item.currency}`}>
                    <thead>
                      <tr>
                        <th scope="col" className={thClass}>Échéance attendue</th>
                        <th scope="col" className={thClass}>Élément</th>
                        <th scope="col" className={thClass}>Catégorie</th>
                        <th scope="col" className={thClass}>Nature</th>
                        <th scope="col" className={thClass}>Sens</th>
                        <th scope="col" className={thClass}>Montant</th>
                      </tr>
                    </thead>
                    <tbody>
                      {base.lines.map((line) => (
                        <tr key={line.id}>
                          <td className={tdClass}>
                            {formatDateOnly(line.expectedDay)}
                            <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                              {detailLine(line)}
                            </span>
                            {line.late ? (
                              <Badge tone="negative">Échu</Badge>
                            ) : null}
                          </td>
                          <td className={tdClass}>{line.label}</td>
                          <td className={tdClass}>{CATEGORY_LABELS[line.category]}</td>
                          <td className={tdClass}>
                            <Badge tone={line.actuality === "CONSTATED" ? "positive" : "warning"}>
                              {line.actuality === "CONSTATED" ? "Constaté" : "Estimé"}
                            </Badge>
                          </td>
                          <td className={tdClass}>
                            {line.direction === "INFLOW" ? "Encaissement" : "Décaissement"}
                          </td>
                          <td className={tdClass}>
                            {line.direction === "OUTFLOW" ? "−" : ""}
                            {moneyText(line.amount, line.currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </TableShell>
                )}
              </div>
            </div>
          </Card>
        );
      })}
    </>
  );
}
