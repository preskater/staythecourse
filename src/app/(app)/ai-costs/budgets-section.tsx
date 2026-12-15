import Decimal from "decimal.js";
import {
  RecommendationControls,
  RecommendationUndoButton,
} from "@/components/recommendation-controls";
import { Badge, Card, EmptyState, Notice, TableShell, tdClass, thClass } from "@/components/ui";
import {
  formatInstant,
  formatMonthLabel,
  monthRange,
  parseMonthKey,
} from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { formatMoney } from "@/lib/money";
import { resolveAlertRules } from "@/modules/alerts/domain";
import { listAlertRules } from "@/modules/alerts/repository";
import { describeAiBudgetScope, toAiBudgetRows, type AiBudgetRowDto } from "@/modules/ai-costs/budgets";
import {
  type AiSpendOutcomeCode,
  type AiSpendRecommendation,
} from "@/modules/ai-costs/recommendations";
import { readAiSpendRecommendations } from "@/modules/ai-costs/recommendation-service";
import { listAiBudgets, readAiBudgetSpend } from "@/modules/ai-costs/repository";
import type { Viewer } from "@/modules/identity/scope";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import { AiBudgetForm } from "./ai-budget-form";
import { DeleteAiBudgetButton } from "./delete-ai-budget-button";
import {
  applyAiRecommendationAction,
  dismissAiRecommendationAction,
  snoozeAiRecommendationAction,
  undoAiRecommendationAction,
} from "./recommendation-actions";

const STATES: Record<AiBudgetRowDto["state"], { label: string; tone: "neutral" | "positive" | "warning" | "negative" }> = {
  "no-data": { label: "Aucune dépense", tone: "neutral" },
  ok: { label: "Sous le seuil", tone: "positive" },
  threshold: { label: "Seuil atteint", tone: "warning" },
  overrun: { label: "Dépassé", tone: "negative" },
};

const CONFIDENCE_LABELS: Record<RecommendationConfidence, string> = {
  LOW: "Faible",
  MEDIUM: "Moyenne",
  HIGH: "Élevée",
};

const OUTCOME_LABELS: Record<AiSpendOutcomeCode, string> = {
  WITHIN_CAP: "Sous le plafond",
  EXCEEDED: "Plafond dépassé",
};

function recommendationInput(
  recommendation: AiSpendRecommendation,
  monthKey: string,
  extra: Record<string, unknown> = {},
) {
  return {
    dimension: recommendation.scope.dimension,
    dimensionValue: recommendation.scope.dimensionValue,
    currency: recommendation.scope.currency,
    month: monthKey,
    ...extra,
  };
}

function recurringNote(recommendation: AiSpendRecommendation): string {
  const attribution = recommendation.evidence.recurringAttribution;
  if (attribution === "workspace") {
    return "tous les abonnements du périmètre";
  }
  return attribution === "owner"
    ? "abonnements rattachés au développeur"
    : "abonnements non ventilés par le registre des coûts sur ce périmètre (aucun ajout)";
}

/**
 * « Budgets » tab of the AI costs page (M12-03, recommendations M17-02): monthly caps
 * per ledger dimension and their spend for the selected month, plus explainable cap
 * proposals from 24 months of metered history and scheduled subscriptions. No currency
 * is ever converted; a missing figure is never shown as zero.
 */
export async function BudgetsSection({
  viewer,
  canWrite,
  monthKey,
}: {
  viewer: Viewer;
  canWrite: boolean;
  monthKey: string;
}) {
  const { year, month } = parseMonthKey(monthKey);
  const range = monthRange(year, month);
  const monthLabel = formatMonthLabel(year, month);

  const [budgets, ruleRows, recommendationRead] = await Promise.all([
    listAiBudgets(viewer.workspaceId),
    listAlertRules(viewer.workspaceId),
    readAiSpendRecommendations(viewer, monthKey),
  ]);
  const spends =
    budgets.length > 0
      ? await readAiBudgetSpend(viewer.workspaceId, budgets, range.start, range.end)
      : [];
  const threshold = resolveAlertRules(ruleRows).find((rule) => rule.kind === "AI_BUDGET_THRESHOLD")!;
  const rows = toAiBudgetRows(budgets, spends, threshold.thresholdPercent ?? new Decimal(0));
  const recommendationSet = recommendationRead.set;

  return (
    <>
      <form method="get" action="/ai-costs" className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="budgets" />
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Mois affiché</span>
          <input
            type="month"
            name="month"
            defaultValue={monthKey}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
          />
        </label>
        <button
          type="submit"
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
        >
          Afficher
        </button>
      </form>

      <Card
        title={`Recommandations de plafond IA — ${monthLabel}`}
        description={`Propositions calculées sur les 24 mois complets avant ${monthLabel} : plafond proposé = abonnements récurrents prévus dans le mois + médiane haute (médiane de la moitié supérieure) des mois sans étiquette abonnement, sur au moins trois mois d'historique. La médiane du mois calendaire cible remplace la médiane globale lorsqu'il a des échantillons sur au moins deux années et que la série compte au moins 12 mois. Une devise n'est jamais convertie ; un plafond déjà égal à la proposition n'est pas affiché.`}
      >
        {recommendationRead.truncated || recommendationSet === null ? (
          <Notice tone="warning">
            L&apos;historique des coûts IA dépasse la limite de lecture : aucune
            recommandation n&apos;est calculée sur un historique partiel.
          </Notice>
        ) : (
          <>
            {recommendationSet.recommendations.length === 0 ? (
              <EmptyState
                title={`Aucune recommandation de plafond pour ${monthLabel}`}
                description={
                  recommendationSet.insufficientScopes > 0
                    ? `${recommendationSet.insufficientScopes} périmètre${recommendationSet.insufficientScopes > 1 ? "s" : ""} n'ont pas encore trois mois d'historique : aucune proposition n'est faite sur une base trop courte.`
                    : "L'historique des coûts IA ne permet aucune proposition : soit il est insuffisant, soit chaque plafond correspond déjà au montant proposé, soit une décision a déjà été enregistrée pour ce mois."
                }
              />
            ) : (
              <div className="flex flex-col gap-4">
                {recommendationSet.recommendations.map((recommendation) => {
                  const evidence = recommendation.evidence;
                  const currency = recommendation.scope.currency;
                  const scopeLabel = describeAiBudgetScope({
                    dimension: recommendation.scope.dimension,
                    dimensionValue: recommendation.scope.dimensionValue,
                  });

                  return (
                    <div
                      key={recommendation.subjectKey}
                      className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <p className="font-medium">
                          {scopeLabel}{" "}
                          <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                            {currency} · Confiance {CONFIDENCE_LABELS[recommendation.confidence]}
                          </span>
                        </p>
                        <p className="text-sm">
                          {recommendation.currentBudget === null ? (
                            <>Aucun plafond</>
                          ) : (
                            <>
                              Plafond actuel :{" "}
                              {formatMoney({
                                amount: recommendation.currentBudget.amount,
                                currency,
                              })}
                            </>
                          )}{" "}
                          → Proposition :{" "}
                          <strong>
                            {formatMoney({
                              amount: recommendation.proposedAmount,
                              currency,
                            })}
                          </strong>
                        </p>
                      </div>

                      <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4">
                        <div>
                          <dt className="text-zinc-500 dark:text-zinc-400">Médiane haute</dt>
                          <dd>
                            {formatMoney({ amount: new Decimal(evidence.upperMedian), currency })}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-zinc-500 dark:text-zinc-400">
                            {evidence.seasonal.applied ? "Base saisonnière" : "Base médiane haute"}
                          </dt>
                          <dd>
                            {formatMoney({ amount: new Decimal(evidence.baseline), currency })}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-zinc-500 dark:text-zinc-400">
                            Prévu récurrent
                          </dt>
                          <dd>
                            {formatMoney({
                              amount: new Decimal(evidence.scheduledRecurring),
                              currency,
                            })}{" "}
                            ({evidence.recurringCount} échéance
                            {evidence.recurringCount > 1 ? "s" : ""})
                          </dd>
                        </div>
                        <div>
                          <dt className="text-zinc-500 dark:text-zinc-400">Tendance</dt>
                          <dd>
                            {evidence.trend === "up"
                              ? "En hausse"
                              : evidence.trend === "down"
                                ? "En baisse"
                                : "Stable"}{" "}
                            ({evidence.trendPercent} %)
                          </dd>
                        </div>
                      </dl>

                      <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                        Fenêtre : {evidence.windowFrom} → {evidence.windowTo} · proposition
                        = récurrent prévu ({recurringNote(recommendation)}) + base sur{" "}
                        {evidence.sampleMonths.length} mois échantillons :{" "}
                        {evidence.sampleMonths.join(", ")}.{" "}
                        {evidence.seasonal.applied
                          ? `Saisonnalité appliquée : médiane haute du mois cible sur ${evidence.seasonal.sameMonthSamples.length} année(s).`
                          : "Saisonnalité non appliquée : échantillons du mois cible ou de la série insuffisants."}
                      </p>

                      <div className="mt-3">
                        <RecommendationControls
                          actions={[
                            {
                              key: "accept",
                              label: "Accepter",
                              primary: true,
                              action: applyAiRecommendationAction,
                              input: recommendationInput(recommendation, monthKey, {
                                proposedAmount: recommendation.proposedAmount.toFixed(2),
                              }),
                            },
                            {
                              key: "dismiss",
                              label: "Ignorer",
                              action: dismissAiRecommendationAction,
                              input: recommendationInput(recommendation, monthKey),
                            },
                            {
                              key: "snooze-7",
                              label: "Reporter 7 j",
                              action: snoozeAiRecommendationAction,
                              input: recommendationInput(recommendation, monthKey, {
                                days: 7,
                              }),
                            },
                            {
                              key: "snooze-30",
                              label: "Reporter 30 j",
                              action: snoozeAiRecommendationAction,
                              input: recommendationInput(recommendation, monthKey, {
                                days: 30,
                              }),
                            },
                          ]}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {recommendationSet.accepted.length > 0 ? (
              <div className="mt-8">
                <h4 className="mb-2 text-sm font-medium">
                  Plafonds acceptés pour {monthLabel}
                </h4>
                <p className="mb-3 max-w-prose text-xs text-zinc-500 dark:text-zinc-400">
                  Une acceptation reste annulable tant que le plafond n&apos;a pas été
                  modifié depuis. Le résultat est mesuré une fois le mois terminé, sur
                  les entrées du périmètre ; un mois sans entrée reste non mesuré.
                </p>
                <div className="flex flex-col gap-3">
                  {recommendationSet.accepted.map((entry) => {
                    const currency = entry.scope.currency;
                    const scopeLabel = describeAiBudgetScope(entry.scope);
                    return (
                      <div
                        key={entry.id}
                        className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
                      >
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <p className="font-medium">
                            {scopeLabel}{" "}
                            <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                              {currency} · Confiance {CONFIDENCE_LABELS[entry.confidence]}
                            </span>
                          </p>
                          <p className="text-sm">
                            Plafond appliqué :{" "}
                            <strong>
                              {formatMoney({
                                amount: new Decimal(entry.appliedAmount),
                                currency,
                              })}
                            </strong>
                          </p>
                        </div>

                        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                          Accepté le {formatInstant(entry.decidedAt)}.
                        </p>

                        {entry.outcome ? (
                          <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3">
                            <div>
                              <dt className="text-zinc-500 dark:text-zinc-400">Résultat</dt>
                              <dd>{OUTCOME_LABELS[entry.outcome.code]}</dd>
                            </div>
                            <div>
                              <dt className="text-zinc-500 dark:text-zinc-400">
                                Dépense du mois
                              </dt>
                              <dd>
                                {formatMoney({
                                  amount: new Decimal(entry.outcome.evidence.total),
                                  currency,
                                })}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-zinc-500 dark:text-zinc-400">Écart</dt>
                              <dd>
                                {formatMoney({
                                  amount: new Decimal(entry.outcome.evidence.difference),
                                  currency,
                                })}
                              </dd>
                            </div>
                          </dl>
                        ) : (
                          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                            Résultat non encore mesuré (mois en cours, mois sans entrée ou
                            historique incomplet).
                          </p>
                        )}

                        <div className="mt-3">
                          <RecommendationUndoButton
                            action={undoAiRecommendationAction}
                            input={{ id: entry.id }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </>
        )}
      </Card>

      <Notice tone="info">
        Un budget IA ne coupe aucune dépense : il déclenche une alerte préventive à{" "}
        {threshold.thresholdPercent?.toString() ?? "0"} % puis une alerte de dépassement (seuils
        réglables sur la page Alertes). La dépense est celle de la vue d&apos;ensemble : entrées
        dont la période commence dans le mois civil, remboursements déduits, dans la devise du
        budget uniquement.
      </Notice>

      {canWrite ? (
        <Card
          title="Nouveau budget IA"
          description="Un même périmètre et une même devise n'ont qu'un budget : en enregistrer un second remplace le montant du premier."
        >
          <AiBudgetForm defaultCurrency={publicEnv.NEXT_PUBLIC_DEFAULT_CURRENCY} />
        </Card>
      ) : null}

      <Card title={`Budgets IA — ${monthLabel}`}>
        {rows.length === 0 ? (
          <EmptyState
            title="Aucun budget IA"
            description="Définissez un plafond mensuel pour tout l'espace, un fournisseur, un projet, un client, un développeur ou un agent."
          />
        ) : (
          <TableShell caption="Budgets IA et dépense du mois">
            <thead>
              <tr>
                <th scope="col" className={thClass}>
                  Périmètre
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Budget
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Dépensé
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Part
                </th>
                <th scope="col" className={thClass}>
                  État
                </th>
                {canWrite ? (
                  <th scope="col" className={thClass}>
                    Actions
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className={tdClass}>{row.scope}</td>
                  <td className={`${tdClass} text-right tabular-nums`}>{row.cap}</td>
                  <td className={`${tdClass} text-right tabular-nums`}>{row.spent ?? "—"}</td>
                  <td className={`${tdClass} text-right tabular-nums`}>{row.percent ?? "—"}</td>
                  <td className={tdClass}>
                    <Badge tone={STATES[row.state].tone}>{STATES[row.state].label}</Badge>
                  </td>
                  {canWrite ? (
                    <td className={tdClass}>
                      <DeleteAiBudgetButton budgetId={row.id} label={row.scope} />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </TableShell>
        )}
      </Card>
    </>
  );
}
