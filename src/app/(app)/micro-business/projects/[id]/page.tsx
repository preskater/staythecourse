import type Decimal from "decimal.js";
import Link from "next/link";
import { notFound } from "next/navigation";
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
import { BILLING_MODEL_LABELS, PROJECT_STATUS_LABELS, type ProjectSummary } from "@/modules/micro-business/domain";
import { MAPPING_SELECTOR_LABELS } from "@/modules/micro-business/mapping";
import { REVENUE_DOCUMENT_KIND_LABELS, REVENUE_STATUS_LABELS } from "@/modules/micro-business/revenue";
import { BILLING_INVOICE_STATUS_LABELS } from "@/modules/profitability/economics";
import { TIME_ENTRY_PAGE } from "@/modules/profitability/economics.repository";
import {
  getProjectEconomics,
  type ProjectEconomicsView,
} from "@/modules/profitability/economics.service";
import {
  BURN_WINDOW_DAYS,
  MIN_BURN_DAYS_WITH_DATA,
  REMAINING_STATE_LABELS,
  type ProjectForecast,
} from "@/modules/profitability/forecast";
import {
  CURRENT_PROFITABILITY_RULE_VERSION,
  PROFITABILITY_RULE_DESCRIPTIONS,
  type ProfitabilityRuleVersion,
} from "@/modules/profitability/rules";
import { MicroBusinessTabs } from "../../micro-business-tabs";

export const dynamic = "force-dynamic";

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

function hoursLabel(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return `${hours} h ${String(rest).padStart(2, "0")} min`;
}

function percentLabel(part: Decimal, whole: Decimal): string {
  return new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 }).format(
    part.dividedBy(whole).times(100).toNumber(),
  );
}

function formatPeriod(project: ProjectSummary): string {
  const start = project.startDate ? formatDateOnly(project.startDate) : "—";
  const end = project.endDate ? formatDateOnly(project.endDate) : "—";
  return `${start} → ${end}`;
}

function remainingSummary(row: ProjectForecast): string {
  const remaining = row.remaining;
  if (remaining.state === "complete") {
    return `${REMAINING_STATE_LABELS.complete} — date de fin atteinte`;
  }
  if (remaining.state === "estimate") {
    return `${REMAINING_STATE_LABELS.estimate} le ${formatDateOnly(remaining.estimate.recordedOn)} — ${remaining.estimate.rationale}`;
  }
  if (remaining.state === "burn") {
    return `${REMAINING_STATE_LABELS.burn} : ${displayAmount(remaining.dailyBurn, row.currency)} / jour × ${remaining.remainingDays} j (${remaining.daysWithData} j de coûts sur ${BURN_WINDOW_DAYS})`;
  }
  return remaining.reason === "no-end-date"
    ? "Date de fin du projet manquante"
    : `Aucun estimé saisi et moins de ${MIN_BURN_DAYS_WITH_DATA} jours de coûts sur ${BURN_WINDOW_DAYS}`;
}

function VarianceCell({ variance, currency }: { variance: Decimal | null; currency: string }) {
  if (variance === null) {
    return <Badge tone="warning">Inconnu</Badge>;
  }

  const sign = variance.greaterThan(0) ? "+" : "";
  const tone = variance.greaterThan(0) ? "negative" : variance.lessThan(0) ? "positive" : "neutral";
  const label = variance.greaterThan(0) ? "Dépassement" : variance.lessThan(0) ? "Économie" : "Conforme";

  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="tabular-nums">
        {sign}
        {displayAmount(variance, currency)}
      </span>
      <Badge tone={tone}>{label}</Badge>
    </span>
  );
}

function MethodCard({ ruleVersion }: { ruleVersion: ProfitabilityRuleVersion }) {
  const method = PROFITABILITY_RULE_DESCRIPTIONS[ruleVersion];
  const definitions: [string, string][] = [
    ["Facturé (émis)", "Somme des factures dont la date d'émission est au plus tard le jour d'arrêté."],
    [
      "Avoirs",
      "Somme des avoirs émis jusque-là ; ils réduisent le facturé net et le reste dû.",
    ],
    ["Reconnu", method.revenue],
    [
      "Encaissé",
      "Paiements reçus moins remboursements, datés au plus tard du jour d'arrêté.",
    ],
    [
      "Reste dû",
      "Facturé net − encaissé − mis en perte, calculé facture par facture (statut dérivé).",
    ],
    ["Coût direct", method.directCost],
    ["Frais généraux", method.overhead],
    ["Marge sur coûts directs", method.contributionMargin],
    ["Résultat du projet", method.result],
    [
      "Écart d'estimé",
      "Coût final implicite = coût direct réalisé à la date de l'estimé + reste à faire estimé. Écart = total retenu de la prévision − coût final implicite (positif : dépassement de l'estimé).",
    ],
    [
      "Factures importées",
      "Les factures importées rapprochées du projet sont listées pour référence ; elles n'entrent ni dans le revenu reconnu ni dans la marge (périmètre M15-01).",
    ],
  ];

  return (
    <Card
      title="Méthode et définitions"
      description={`Règles de rentabilité ${ruleVersion} pour les revenus, coûts et marge ; règles de coût final v1 pour la prévision. Chaque chiffre est un cumul par devise, jamais converti.`}
    >
      <dl className="flex flex-col gap-2 text-sm">
        {definitions.map(([label, text]) => (
          <div key={label}>
            <dt className="font-medium">{label}</dt>
            <dd className="text-zinc-600 dark:text-zinc-400">{text}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function SummaryCard({ view }: { view: ProjectEconomicsView }) {
  return (
    <Card
      title="Synthèse par devise"
      description="Cumul depuis l'origine jusqu'au jour d'arrêté. Une devise sans revenu ou sans coût l'écrit plutôt que d'afficher un zéro trompeur ; les colonnes confidentielles ne sont affichées qu'avec la permission « taux internes »."
    >
      {view.currencies.length === 0 ? (
        view.revenueError === "too-large" ? (
          <Notice tone="warning">
            Revenus indisponibles : trop de documents pour calculer la synthèse plutôt qu&apos;un
            total partiel.
          </Notice>
        ) : (
          <EmptyState
            title="Aucune donnée économique"
            description="Dès qu'une facture, un coût, un import ou un estimé existera pour ce projet, la synthèse apparaîtra ici."
          />
        )
      ) : (
        <TableShell caption="Synthèse économique du projet par devise">
          <thead>
            <tr>
              <th scope="col" className={thClass}>Devise</th>
              <th scope="col" className={thClass}>Facturé</th>
              <th scope="col" className={thClass}>Avoirs</th>
              <th scope="col" className={thClass}>Reconnu</th>
              <th scope="col" className={thClass}>Encaissé</th>
              <th scope="col" className={thClass}>Reste dû</th>
              <th scope="col" className={thClass}>Coût direct</th>
              <th scope="col" className={thClass}>Frais généraux</th>
              <th scope="col" className={thClass}>Marge sur coûts directs</th>
              <th scope="col" className={thClass}>Résultat</th>
            </tr>
          </thead>
          <tbody>
            {view.currencies.map((currency) => {
              const revenue = view.revenue.find((row) => row.currency === currency) ?? null;
              const cost =
                view.confidential?.costs.find((row) => row.currency === currency) ?? null;

              return (
                <tr key={currency}>
                  <td className={tdClass}>{currency}</td>
                  {revenue ? (
                    <>
                      <td className={`${tdClass} tabular-nums`}>{displayAmount(revenue.invoiced, currency)}</td>
                      <td className={`${tdClass} tabular-nums`}>{displayAmount(revenue.creditNotes, currency)}</td>
                      <td className={`${tdClass} tabular-nums`}>{displayAmount(revenue.recognised, currency)}</td>
                      <td className={`${tdClass} tabular-nums`}>{displayAmount(revenue.collected, currency)}</td>
                      <td className={`${tdClass} tabular-nums`}>{displayAmount(revenue.outstanding, currency)}</td>
                    </>
                  ) : view.revenueError === "too-large" ? (
                    <td className={tdClass} colSpan={5}>
                      <Badge>Indisponible</Badge>
                    </td>
                  ) : (
                    <td className="text-xs text-zinc-500 dark:text-zinc-400" colSpan={5}>
                      Aucun revenu enregistré
                    </td>
                  )}
                  {view.confidential ? (
                    cost ? (
                      <>
                        <td className={`${tdClass} tabular-nums`}>{displayAmount(cost.directCost, currency)}</td>
                        <td className={`${tdClass} tabular-nums`}>{displayAmount(cost.overhead, currency)}</td>
                        <td className={`${tdClass} tabular-nums`}>{displayAmount(cost.contributionMargin, currency)}</td>
                        <td className={`${tdClass} tabular-nums`}>{displayAmount(cost.result, currency)}</td>
                      </>
                    ) : (
                      <td className="text-xs text-zinc-500 dark:text-zinc-400" colSpan={4}>
                        Aucun coût attribué
                      </td>
                    )
                  ) : (
                    <td className={tdClass} colSpan={4}>
                      <Badge>Indisponible</Badge>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </TableShell>
      )}
    </Card>
  );
}

function RevenueDocumentsCard({ view }: { view: ProjectEconomicsView }) {
  return (
    <Card
      title="Revenus — documents"
      description="Factures et avoirs émis jusqu'au jour d'arrêté, avec leurs encaissements, remboursements et pertes. Chaque ligne est une source de la synthèse."
    >
      <p className="text-xs">
        <Link href="/micro-business/revenue" className="underline">
          Gérer les revenus
        </Link>
      </p>
      {view.revenueError === "too-large" ? (
        <Notice tone="warning">
          Trop de documents de revenu pour établir le détail : aucun chiffre de revenu n&apos;est
          affiché plutôt qu&apos;un total partiel.
        </Notice>
      ) : view.documents.length === 0 ? (
        <EmptyState
          title="Aucune facture ni avoir"
          description="Les documents de revenu du projet apparaîtront ici avec leur reconnaissance et leurs règlements."
        />
      ) : (
        <TableShell caption="Documents de revenu du projet">
          <thead>
            <tr>
              <th scope="col" className={thClass}>Type</th>
              <th scope="col" className={thClass}>Date</th>
              <th scope="col" className={thClass}>Montant</th>
              <th scope="col" className={thClass}>Reconnu (instantané)</th>
              <th scope="col" className={thClass}>Encaissé</th>
              <th scope="col" className={thClass}>Reste dû</th>
              <th scope="col" className={thClass}>Statut</th>
              <th scope="col" className={thClass}>Notes</th>
            </tr>
          </thead>
          <tbody>
            {view.documents.map((document) => (
              <tr key={document.id}>
                <td className={tdClass}>
                  {REVENUE_DOCUMENT_KIND_LABELS[document.kind]}
                  {document.creditNoteFor ? (
                    <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                      sur facture du {formatDateOnly(document.creditNoteFor.issuedOn)}
                    </span>
                  ) : null}
                </td>
                <td className={tdClass}>{formatDateOnly(document.issuedOn)}</td>
                <td className={`${tdClass} tabular-nums`}>
                  {displayAmount(document.amount, document.currency)}
                </td>
                <td className={tdClass}>
                  {document.kind === "CREDIT_NOTE" ? (
                    "—"
                  ) : document.recognisedOn !== null && document.recognisedAmount !== null ? (
                    <span>
                      {formatDateOnly(document.recognisedOn)}
                      <span className="block tabular-nums">
                        {displayAmount(document.recognisedAmount, document.currency)}
                      </span>
                    </span>
                  ) : (
                    "À l'émission"
                  )}
                </td>
                <td className={`${tdClass} tabular-nums`}>
                  {document.collected === null ? "—" : displayAmount(document.collected, document.currency)}
                </td>
                <td className={`${tdClass} tabular-nums`}>
                  {document.outstanding === null
                    ? "—"
                    : displayAmount(document.outstanding, document.currency)}
                </td>
                <td className={tdClass}>
                  {document.status === null ? "—" : REVENUE_STATUS_LABELS[document.status]}
                </td>
                <td className={tdClass}>
                  {document.notes ? (
                    <span className="block max-w-56 truncate text-xs text-zinc-500 dark:text-zinc-400">
                      {document.notes}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </TableShell>
      )}
    </Card>
  );
}

function ImportedInvoicesCard({ view }: { view: ProjectEconomicsView }) {
  const { rows, truncated } = view.importedInvoices;

  return (
    <Card
      title="Factures importées rapprochées"
      description="Factures et avoirs importés du fournisseur de facturation rattachés à ce projet. Hors périmètre de la marge M15-01 : ni le revenu reconnu ni le résultat ne les comptent ; ils sont affichés pour référence."
    >
      <p className="text-xs">
        <Link href="/micro-business/matching" className="underline">
          Rapprochement des factures
        </Link>
      </p>
      {truncated ? (
        <Notice tone="warning">Liste limitée aux documents les plus récents.</Notice>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          title="Aucune facture importée rapprochée"
          description="Les factures importées sans projet rattaché restent dans le rapprochement."
        />
      ) : (
        <TableShell caption="Factures importées rapprochées du projet">
          <thead>
            <tr>
              <th scope="col" className={thClass}>Type</th>
              <th scope="col" className={thClass}>Numéro</th>
              <th scope="col" className={thClass}>Fournisseur</th>
              <th scope="col" className={thClass}>Statut</th>
              <th scope="col" className={thClass}>Émission</th>
              <th scope="col" className={thClass}>Devise</th>
              <th scope="col" className={thClass}>Total</th>
              <th scope="col" className={thClass}>Encaissé</th>
              <th scope="col" className={thClass}>Reste dû</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((invoice) => (
              <tr key={invoice.id}>
                <td className={tdClass}>{invoice.kind === "INVOICE" ? "Facture" : "Avoir"}</td>
                <td className={tdClass}>{invoice.number ?? invoice.externalId}</td>
                <td className={tdClass}>{invoice.provider}</td>
                <td className={tdClass}>
                  {BILLING_INVOICE_STATUS_LABELS[invoice.status] ?? invoice.status}
                </td>
                <td className={tdClass}>
                  {invoice.issuedOn === null ? "—" : formatDateOnly(invoice.issuedOn)}
                </td>
                <td className={tdClass}>{invoice.currency}</td>
                <td className={`${tdClass} tabular-nums`}>
                  {displayAmount(invoice.total, invoice.currency)}
                </td>
                <td className={`${tdClass} tabular-nums`}>
                  {displayAmount(invoice.amountPaid, invoice.currency)}
                </td>
                <td className={`${tdClass} tabular-nums`}>
                  {displayAmount(invoice.amountDue, invoice.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </TableShell>
      )}
    </Card>
  );
}

function CostsCard({ view }: { view: ProjectEconomicsView }) {
  const confidential = view.confidential;
  if (confidential === null) return null;
  const { costs } = confidential;

  return (
    <Card
      title="Coûts directs et frais généraux"
      description="Un chiffre par devise, jamais converti. Les entrées attribuées montrent le montant complet et la part qui revient au projet ; les frais généraux sont répartis au prorata du revenu reconnu."
    >
      {costs.length === 0 ? (
        <EmptyState
          title="Aucun coût attribué à ce projet"
          description="Le registre des coûts ne contient aucune entrée attribuée à ce projet sur la période."
        />
      ) : (
        <div className="flex flex-col gap-6">
          {costs.map((cost) => (
            <section key={cost.currency} className="flex flex-col gap-3">
              <h3 className="text-sm font-semibold">Devise {cost.currency}</h3>
              <dl className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-xs text-zinc-500 dark:text-zinc-400">Coût direct</dt>
                  <dd className="tabular-nums">{displayAmount(cost.directCost, cost.currency)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-zinc-500 dark:text-zinc-400">Frais généraux répartis</dt>
                  <dd className="tabular-nums">{displayAmount(cost.overhead, cost.currency)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-zinc-500 dark:text-zinc-400">Marge sur coûts directs</dt>
                  <dd className="tabular-nums">
                    {displayAmount(cost.contributionMargin, cost.currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-zinc-500 dark:text-zinc-400">Résultat du projet</dt>
                  <dd className="tabular-nums">{displayAmount(cost.result, cost.currency)}</dd>
                </div>
              </dl>

              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Frais généraux de la devise sur la période :{" "}
                {displayAmount(cost.overheadPool, cost.currency)} dont non répartis{" "}
                {displayAmount(cost.overheadUnallocated, cost.currency)}.
                {cost.revenueShareBasis
                  ? ` Part du projet = frais généraux × revenu reconnu du projet ${displayAmount(cost.revenueShareBasis.projectRevenue, cost.currency)} ÷ revenu total éligible ${displayAmount(cost.revenueShareBasis.eligibleRevenue, cost.currency)} (${percentLabel(cost.revenueShareBasis.projectRevenue, cost.revenueShareBasis.eligibleRevenue)} %).`
                  : " Aucun revenu reconnu positif dans la devise : les frais généraux restent non répartis."}
              </p>

              <h4 className="text-sm font-medium">Entrées de coût attribuées au projet</h4>
              {cost.directEntries.length === 0 ? (
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Aucune entrée de coût direct.
                </p>
              ) : (
                <TableShell caption={`Coûts directs attribués au projet — ${cost.currency}`}>
                  <thead>
                    <tr>
                      <th scope="col" className={thClass}>Date</th>
                      <th scope="col" className={thClass}>Libellé</th>
                      <th scope="col" className={thClass}>Origine</th>
                      <th scope="col" className={thClass}>Actualité</th>
                      <th scope="col" className={thClass}>Montant de l&apos;entrée</th>
                      <th scope="col" className={thClass}>Part du projet</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cost.directEntries.map((entry, index) => (
                      <tr key={`${entry.entryId ?? "entry"}:${index}`}>
                        <td className={tdClass}>{formatDateOnly(entry.periodStart)}</td>
                        <td className={tdClass}>{entry.label ?? "—"}</td>
                        <td className={tdClass}>{entry.source}</td>
                        <td className={tdClass}>{entry.actuality}</td>
                        <td className={`${tdClass} tabular-nums`}>
                          {displayAmount(entry.entryAmount, cost.currency)}
                        </td>
                        <td className={`${tdClass} tabular-nums`}>
                          {displayAmount(entry.share, cost.currency)}
                          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                            {entry.wholeEntry ? "entrée entière" : "part attribuée"}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </TableShell>
              )}

              {cost.overheadEntries.length > 0 ? (
                <>
                  <h4 className="text-sm font-medium">Entrées du pool de frais généraux</h4>
                  <TableShell caption={`Frais généraux de la devise — ${cost.currency}`}>
                    <thead>
                      <tr>
                        <th scope="col" className={thClass}>Date</th>
                        <th scope="col" className={thClass}>Libellé</th>
                        <th scope="col" className={thClass}>Origine</th>
                        <th scope="col" className={thClass}>Actualité</th>
                        <th scope="col" className={thClass}>Part non attribuée</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cost.overheadEntries.map((entry, index) => (
                        <tr key={`${entry.entryId ?? "overhead"}:${index}`}>
                          <td className={tdClass}>{formatDateOnly(entry.periodStart)}</td>
                          <td className={tdClass}>{entry.label ?? "—"}</td>
                          <td className={tdClass}>{entry.source}</td>
                          <td className={tdClass}>{entry.actuality}</td>
                          <td className={`${tdClass} tabular-nums`}>
                            {displayAmount(entry.overheadShare, cost.currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </TableShell>
                </>
              ) : null}
            </section>
          ))}

          {confidential.explorerAvailable && confidential.explorerFrom !== null ? (
            <p className="text-sm">
              <Link
                href={`/ai-costs?tab=explorer&project=${encodeURIComponent(view.project.id)}&from=${toDateOnlyString(confidential.explorerFrom)}&to=${toDateOnlyString(view.asOf)}`}
                className="underline"
              >
                Ouvrir dans l&apos;explorateur des coûts
              </Link>
              <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                L&apos;explorateur filtre sur le projet porté par l&apos;entrée elle-même : les
                parts issues d&apos;une répartition (déjà comptées ci-dessus) n&apos;y figurent pas.
              </span>
            </p>
          ) : (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Explorateur des coûts : aucune entrée du registre ne porte directement ce projet ;
              seules des parts réparties existent.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

function ForecastCard({ view }: { view: ProjectEconomicsView }) {
  const forecast = view.confidential?.forecast ?? [];

  return (
    <Card
      title="Prévision du coût final"
      description="Prévision M15-02 arrêtée au jour d'arrêté : réalisé à date, reste à faire (estimé saisi ou projection au rythme récent) et engagements récurrents, avec surcharge éventuelle."
    >
      <p className="text-xs">
        <Link href="/micro-business/forecast" className="underline">
          Coût final — saisir un estimé ou une surcharge
        </Link>
      </p>
      {forecast.length === 0 ? (
        <EmptyState
          title="Aucune prévision pour ce projet"
          description="Aucun coût, estimé ou engagement récurrent ne permet encore de calculer un coût final."
        />
      ) : (
        <TableShell caption="Prévision du coût final du projet">
          <thead>
            <tr>
              <th scope="col" className={thClass}>Devise</th>
              <th scope="col" className={thClass}>Réalisé à date</th>
              <th scope="col" className={thClass}>Reste à faire</th>
              <th scope="col" className={thClass}>Récurrents</th>
              <th scope="col" className={thClass}>Total calculé</th>
              <th scope="col" className={thClass}>Surcharge</th>
              <th scope="col" className={thClass}>Total retenu</th>
            </tr>
          </thead>
          <tbody>
            {forecast.map((row) => (
              <tr key={row.currency}>
                <td className={tdClass}>{row.currency}</td>
                <td className={`${tdClass} tabular-nums`}>
                  {displayAmount(row.actualToDate, row.currency)}
                </td>
                <td className={tdClass}>
                  {row.remaining.amount === null ? (
                    <Badge tone="warning">{REMAINING_STATE_LABELS.insufficient}</Badge>
                  ) : (
                    <span className="tabular-nums">
                      {displayAmount(row.remaining.amount, row.currency)}
                    </span>
                  )}
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                    {remainingSummary(row)}
                  </span>
                </td>
                <td className={`${tdClass} tabular-nums`}>
                  {displayAmount(row.recurring.total, row.currency)}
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
                    "—"
                  ) : (
                    <>
                      <span className="tabular-nums">
                        {displayAmount(row.override.amount, row.currency)}
                      </span>
                      <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                        du {formatDateOnly(row.override.recordedOn)} — {row.override.rationale}
                      </span>
                    </>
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
      )}
    </Card>
  );
}

function EstimateVarianceCard({ view }: { view: ProjectEconomicsView }) {
  const variances = view.confidential?.estimateVariance ?? [];

  return (
    <Card
      title="Écart d'estimé"
      description="Coût final implicite = coût direct réalisé à la date de l'estimé + reste à faire estimé. Écart = total retenu de la prévision − coût final implicite : positif, le projet dépasserait l'estimé ; négatif, il resterait en dessous. Le total retenu est inconnu tant que la prévision ne peut pas être calculée."
    >
      {variances.length === 0 ? (
        <EmptyState
          title="Aucun estimé saisi"
          description="Enregistrez un estimé de reste à faire dans la page Coût final pour suivre l'écart avec la prévision."
        />
      ) : (
        <div className="flex flex-col gap-6">
          {variances.map((variance) => (
            <section key={variance.currency} className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold">
                Devise {variance.currency} — total retenu (prévision) :{" "}
                {variance.retainedTotal === null ? (
                  <Badge tone="warning">Inconnu</Badge>
                ) : (
                  <span className="tabular-nums">
                    {displayAmount(variance.retainedTotal, variance.currency)}
                  </span>
                )}
              </h3>
              <TableShell caption={`Écart d'estimé — ${variance.currency}`}>
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>Date</th>
                    <th scope="col" className={thClass}>Reste à faire estimé</th>
                    <th scope="col" className={thClass}>Justification</th>
                    <th scope="col" className={thClass}>Coût direct à la date</th>
                    <th scope="col" className={thClass}>Coût final implicite</th>
                    <th scope="col" className={thClass}>Écart</th>
                  </tr>
                </thead>
                <tbody>
                  {variance.rows.map((row) => (
                    <tr key={row.id}>
                      <td className={tdClass}>
                        {formatDateOnly(row.recordedOn)}
                        {row.latest ? (
                          <span className="block">
                            <Badge>Dernier</Badge>
                          </span>
                        ) : null}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {displayAmount(row.estimatedRemaining, variance.currency)}
                      </td>
                      <td className={tdClass}>{row.rationale}</td>
                      <td className={`${tdClass} tabular-nums`}>
                        {displayAmount(row.directCostAtEstimate, variance.currency)}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {displayAmount(row.impliedTotal, variance.currency)}
                      </td>
                      <td className={tdClass}>
                        <VarianceCell variance={row.variance} currency={variance.currency} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            </section>
          ))}
        </div>
      )}
    </Card>
  );
}

function DeliveryCard({ view }: { view: ProjectEconomicsView }) {
  const { delivery } = view;

  return (
    <Card
      title="Activité de livraison"
      description="Dépôts reliés au projet (règle dépôt → projet M14-01) et temps suivis rattachés au projet. Aucun taux interne ni coût n'est montré dans cette section."
    >
      {!delivery.developmentEnabled ? (
        <Notice tone="info">
          Module Développement inactif : les temps suivis et les liens vers les intégrations ne
          sont pas lus.
        </Notice>
      ) : null}

      <div className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold">Dépôts reliés</h3>
        {delivery.repositories.length === 0 ? (
          <EmptyState
            title="Aucun dépôt relié"
            description="Reliez un dépôt au projet dans la page Dépôts pour rattacher son activité."
          />
        ) : (
          <ul className="flex flex-col gap-1 text-sm">
            {delivery.repositories.map(({ repository, displayName }) => {
              const rules = delivery.mappings
                .filter((mapping) => mapping.repository === repository)
                .map(
                  (mapping) =>
                    `${MAPPING_SELECTOR_LABELS[mapping.selector]}${mapping.value ? ` « ${mapping.value} »` : ""}`,
                )
                .join(", ");
              return (
                <li key={repository}>
                  {delivery.developmentEnabled && displayName ? (
                    <Link
                      href={`/integrations?repo=${encodeURIComponent(displayName)}`}
                      className="font-medium underline-offset-2 hover:underline"
                    >
                      {displayName}
                    </Link>
                  ) : (
                    <span className="font-medium">{displayName ?? repository}</span>
                  )}
                  <span className="text-xs text-zinc-500 dark:text-zinc-400"> — {rules}</span>
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          <Link href="/micro-business/mapping" className="underline">
            Règles dépôt → projet
          </Link>
          {delivery.developmentEnabled ? (
            <>
              {" · "}
              <Link href="/integrations" className="underline">
                Intégrations
              </Link>
              {" · "}
              <Link href="/engineering" className="underline">
                Coûts d&apos;ingénierie
              </Link>
            </>
          ) : null}
        </p>
      </div>

      {delivery.developmentEnabled ? (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold">Temps suivis</h3>
          {delivery.time && delivery.time.count > 0 ? (
            <>
              <p className="text-sm">
                {hoursLabel(delivery.time.totalMinutes)} sur {delivery.time.count} entrée
                {delivery.time.count > 1 ? "s" : ""}.
              </p>
              {delivery.time.truncated ? (
                <Notice tone="warning">
                  Liste limitée aux {TIME_ENTRY_PAGE} entrées les plus récentes ; le total couvre
                  toutes les entrées.
                </Notice>
              ) : null}
              <TableShell caption="Temps suivis rattachés au projet">
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>Date</th>
                    <th scope="col" className={thClass}>Dépôt</th>
                    <th scope="col" className={thClass}>MR</th>
                    <th scope="col" className={thClass}>Minutes</th>
                  </tr>
                </thead>
                <tbody>
                  {delivery.time.rows.map((entry) => (
                    <tr key={entry.id}>
                      <td className={tdClass}>{formatDateOnly(entry.spentOn)}</td>
                      <td className={tdClass}>{entry.repository}</td>
                      <td className={tdClass}>
                        {entry.mergeRequestNumber === null ? "—" : `#${entry.mergeRequestNumber}`}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>{entry.durationMinutes}</td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            </>
          ) : (
            <EmptyState
              title="Aucun temps suivi rattaché à ce projet"
              description="Les temps suivis proviennent des intégrations ; un dépôt sans règle reste non attribué."
            />
          )}
        </div>
      ) : null}
    </Card>
  );
}

/**
 * « Économie du projet » — one project, lifetime to the as-of day (M15-03).
 *
 * Revenue (issued, recognised, paid), costs, margin, forecast at completion, estimate
 * variance and delivery activity, each with its drill-down rows. Confidential fields
 * (costs, margin, forecast, estimate variance) are only read and rendered with
 * `read-internal-rates`; other roles see them as "Indisponible".
 */
export default async function ProjectEconomicsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requireUser();

  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const { id } = await params;
  const asOf = todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  const view = await getProjectEconomics(user, id, { asOf });
  if (!view) {
    notFound();
  }

  const ruleVersion = view.confidential?.ruleVersion ?? CURRENT_PROFITABILITY_RULE_VERSION;

  return (
    <>
      <PageHeader
        title={view.project.name}
        description={`Économie du projet${view.project.clientName ? ` — ${view.project.clientName}` : ""} · ${BILLING_MODEL_LABELS[view.project.billingModel]} · ${PROJECT_STATUS_LABELS[view.project.status]} · ${view.project.currency} · ${formatPeriod(view.project)}`}
        actions={
          <Link href="/micro-business" className="text-xs underline">
            ← Micro-entreprise
          </Link>
        }
      />
      <MicroBusinessTabs current="/micro-business" />

      <Notice tone="info">
        Cumul depuis l&apos;origine du projet jusqu&apos;au {formatDateOnly(view.asOf)}, par devise,
        sans conversion. Revenus, coûts et marge suivent les règles de rentabilité {ruleVersion} ;
        la prévision suit les règles de coût final v1. Cette page ne modifie aucune donnée.
      </Notice>

      {view.project.archived ? (
        <Notice tone="info">
          Ce projet est archivé : ses chiffres restent consultables tels quels.
        </Notice>
      ) : null}

      {view.revenueError === "too-large" ? (
        <Notice tone="warning">
          Trop de documents de revenu pour lire ce projet en entier : les revenus ne sont pas
          calculés plutôt que partiels. Les coûts et l&apos;activité de livraison restent affichés.
        </Notice>
      ) : null}

      {view.confidentialError === "too-large" ? (
        <Notice tone="warning">
          Trop de lignes pour calculer exactement les coûts, la marge, la prévision et l&apos;écart
          d&apos;estimé : ces sections sont masquées plutôt que partielles.
        </Notice>
      ) : null}

      {view.confidential === null && view.confidentialError === null ? (
        <Notice tone="warning">
          Les coûts, la marge, la prévision du coût final et l&apos;écart d&apos;estimé sont
          masqués : ils demandent la permission « taux internes », réservée au propriétaire de
          l&apos;espace. Le revenu, les factures importées et l&apos;activité de livraison restent
          visibles.
        </Notice>
      ) : null}

      <MethodCard ruleVersion={ruleVersion} />
      <SummaryCard view={view} />
      <RevenueDocumentsCard view={view} />
      <ImportedInvoicesCard view={view} />

      {view.confidential !== null ? (
        <>
          <CostsCard view={view} />
          <ForecastCard view={view} />
          <EstimateVarianceCard view={view} />
        </>
      ) : null}

      <DeliveryCard view={view} />
    </>
  );
}
