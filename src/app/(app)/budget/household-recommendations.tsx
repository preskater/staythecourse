import Decimal from "decimal.js";
import { EmptyState, Notice } from "@/components/ui";
import { formatInstant, formatMonthLabel, parseMonthKey } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import {
  RecommendationControls,
  RecommendationUndoButton,
} from "@/components/recommendation-controls";
import type { CategoryKind } from "@/modules/budget/domain";
import type { BudgetRecommendationOutcome, RecommendationTrend } from "@/modules/budget/recommendations";
import { readBudgetRecommendations } from "@/modules/budget/recommendation-service";
import type { Viewer } from "@/modules/identity/scope";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import {
  applyRecommendationAction,
  dismissRecommendationAction,
  snoozeRecommendationAction,
  undoRecommendationAction,
} from "./recommendation-actions";

const KIND_LABELS: Record<CategoryKind, string> = {
  INCOME: "Recette",
  EXPENSE: "Dépense",
};

const TREND_LABELS: Record<RecommendationTrend, string> = {
  up: "En hausse",
  down: "En baisse",
  stable: "Stable",
};

const CONFIDENCE_LABELS: Record<RecommendationConfidence, string> = {
  LOW: "Faible",
  MEDIUM: "Moyenne",
  HIGH: "Élevée",
};

const OUTCOME_LABELS: Record<BudgetRecommendationOutcome, string> = {
  WITHIN_ENVELOPE: "Dans l'enveloppe",
  EXCEEDED: "Enveloppe dépassée",
  TARGET_MET: "Objectif de recettes atteint",
  BELOW_TARGET: "Recettes sous l'objectif",
};

/**
 * "Recommandations" under the household overview (M8-05, generalised by M17-01).
 *
 * Every proposal shows its formula, window, sample months, confidence and supporting
 * statistics. Accepting applies exactly the displayed amount after the server recomputes
 * it; dismissing, snoozing (7 or 30 days) and undoing record decisions. Accepted
 * recommendations stay listed with their measured outcome and an undo control that
 * refuses to overwrite later edits to the envelope.
 */
export async function HouseholdRecommendations({
  viewer,
  monthKey,
}: {
  viewer: Viewer;
  monthKey: string;
}) {
  const { set, truncated } = await readBudgetRecommendations(viewer, monthKey);
  const { year, month } = parseMonthKey(monthKey);
  const monthLabel = formatMonthLabel(year, month);

  return (
    <section className="mt-10">
      <h3 className="mb-2 text-base font-medium">Recommandations budgétaires</h3>
      <p className="mb-4 max-w-prose text-sm text-zinc-600 dark:text-zinc-400">
        Calculées sur les opérations partagées des 24 mois complets avant{" "}
        {monthLabel}. Base = médiane des mois où la catégorie a été utilisée (au moins
        trois mois), remplacée par la médiane du mois calendaire cible lorsque celui-ci
        a des échantillons sur au moins deux années et que la série compte au moins 12
        mois ; un poste récurrent partagé dû dans le mois forme un plancher
        (proposition = max(base, récurrent prévu)). Une moyenne, l&apos;étendue, la
        tendance et la saisonnalité sont affichées comme preuves. Confiance : faible
        (3 mois), moyenne (4–5), élevée (6 ou plus). Accepter met à jour
        l&apos;enveloppe partagée du mois ou en crée une partagée ; rien n&apos;est
        appliqué sans votre confirmation. Une acceptation peut être annulée tant que le
        budget n&apos;a pas été modifié depuis ; une recommandation reportée réapparaît
        à l&apos;échéance.
      </p>

      {truncated ? (
        <Notice tone="warning">
          L&apos;historique partagé dépasse la limite de lecture : aucune
          recommandation n&apos;est calculée sur un historique partiel.
        </Notice>
      ) : set === null ? null : (
        <>
          {set.recommendations.length === 0 ? (
            <EmptyState
              title={`Aucune recommandation pour ${monthLabel}`}
              description={
                set.insufficientCategories > 0
                  ? `${set.insufficientCategories} catégorie${set.insufficientCategories > 1 ? "s" : ""} partagée${set.insufficientCategories > 1 ? "s" : ""} n'ont pas encore trois mois d'historique : aucune proposition n'est faite sur une base trop courte.`
                  : "L'historique partagé ne permet aucune proposition : soit il est insuffisant, soit chaque enveloppe correspond déjà au montant proposé, soit une décision a déjà été enregistrée pour ce mois."
              }
            />
          ) : (
            <div className="flex flex-col gap-4">
              {set.recommendations.map((recommendation) => {
                const evidence = recommendation.evidence;
                const currency = recommendation.currency;

                return (
                  <div
                    key={`${recommendation.categoryId}-${currency}`}
                    className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="font-medium">
                        {recommendation.categoryName}{" "}
                        <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                          {KIND_LABELS[recommendation.categoryKind]} · {currency} ·
                          Confiance {CONFIDENCE_LABELS[recommendation.confidence]}
                        </span>
                      </p>
                      <p className="text-sm">
                        {recommendation.currentBudget === null ? (
                          <>Aucun budget partagé</>
                        ) : (
                          <>
                            Budget actuel :{" "}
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
                        <dt className="text-zinc-500 dark:text-zinc-400">Médiane</dt>
                        <dd>
                          {formatMoney({
                            amount: new Decimal(evidence.median),
                            currency,
                          })}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">Moyenne</dt>
                        <dd>
                          {formatMoney({
                            amount: new Decimal(evidence.average),
                            currency,
                          })}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">Étendue</dt>
                        <dd>
                          {formatMoney({
                            amount: new Decimal(evidence.min),
                            currency,
                          })}{" "}
                          –{" "}
                          {formatMoney({
                            amount: new Decimal(evidence.max),
                            currency,
                          })}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">Tendance</dt>
                        <dd>
                          {TREND_LABELS[evidence.trend]} ({evidence.trendPercent} %)
                        </dd>
                      </div>
                      {evidence.aboveBudgetMonths === null ? null : (
                        <div>
                          <dt className="text-zinc-500 dark:text-zinc-400">
                            Mois au-dessus du budget
                          </dt>
                          <dd>
                            {evidence.aboveBudgetMonths} / {evidence.sampleMonths.length}
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          {evidence.seasonal.applied ? "Base saisonnière" : "Base médiane"}
                        </dt>
                        <dd>
                          {formatMoney({
                            amount: new Decimal(evidence.baseline),
                            currency,
                          })}
                        </dd>
                      </div>
                      {evidence.recurringCount > 0 ? (
                        <div>
                          <dt className="text-zinc-500 dark:text-zinc-400">
                            Récurrent prévu
                          </dt>
                          <dd>
                            {formatMoney({
                              amount: new Decimal(evidence.recurringTotal),
                              currency,
                            })}
                            {evidence.recurringApplied ? " (plancher appliqué)" : ""}
                          </dd>
                        </div>
                      ) : null}
                    </dl>

                    <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                      Fenêtre : {evidence.windowFrom} → {evidence.windowTo} ·
                      proposition = max(base, récurrent) sur {evidence.sampleMonths.length}{" "}
                      mois utilisés : {evidence.sampleMonths.join(", ")}.{" "}
                      {evidence.seasonal.applied
                        ? `Saisonnalité appliquée : médiane du mois cible sur ${evidence.seasonal.sameMonthSamples.length} année(s) (${evidence.seasonal.sameMonthSamples.map((sample) => sample.month).join(", ")})${evidence.seasonal.sameMonthMedian ? ` = ${evidence.seasonal.sameMonthMedian}` : ""}.`
                        : "Saisonnalité non appliquée : échantillons du mois cible ou de la série insuffisants."}
                    </p>

                    <div className="mt-3">
                      <RecommendationControls
                        actions={[
                          {
                            key: "accept",
                            label: "Accepter",
                            primary: true,
                            action: applyRecommendationAction,
                            input: {
                              categoryId: recommendation.categoryId,
                              currency,
                              month: monthKey,
                              proposedAmount: recommendation.proposedAmount.toFixed(2),
                            },
                          },
                          {
                            key: "dismiss",
                            label: "Ignorer",
                            action: dismissRecommendationAction,
                            input: {
                              categoryId: recommendation.categoryId,
                              currency,
                              month: monthKey,
                            },
                          },
                          {
                            key: "snooze-7",
                            label: "Reporter 7 j",
                            action: snoozeRecommendationAction,
                            input: {
                              categoryId: recommendation.categoryId,
                              currency,
                              month: monthKey,
                              days: 7,
                            },
                          },
                          {
                            key: "snooze-30",
                            label: "Reporter 30 j",
                            action: snoozeRecommendationAction,
                            input: {
                              categoryId: recommendation.categoryId,
                              currency,
                              month: monthKey,
                              days: 30,
                            },
                          },
                        ]}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {set.accepted.length > 0 ? (
            <div className="mt-8">
              <h4 className="mb-2 text-sm font-medium">
                Recommandations acceptées pour {monthLabel}
              </h4>
              <p className="mb-3 max-w-prose text-xs text-zinc-500 dark:text-zinc-400">
                Une acceptation reste annulable tant que le budget concerné n&apos;a pas
                été modifié depuis. Le résultat est mesuré une fois le mois terminé, sur
                les opérations partagées.
              </p>
              <div className="flex flex-col gap-3">
                {set.accepted.map((entry) => {
                  const currency = entry.currency;

                  return (
                    <div
                      key={entry.id}
                      className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <p className="font-medium">
                          {entry.categoryName}{" "}
                          <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                            {KIND_LABELS[entry.categoryKind]} · {currency} · Confiance{" "}
                            {CONFIDENCE_LABELS[entry.confidence]}
                          </span>
                        </p>
                        <p className="text-sm">
                          Enveloppe appliquée :{" "}
                          <strong>
                            {formatMoney({
                              amount: new Decimal(entry.appliedAmount),
                              currency,
                            })}
                          </strong>
                        </p>
                      </div>

                      <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                        Acceptée le {formatInstant(entry.decidedAt)}.
                      </p>

                      {entry.outcome ? (
                        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3">
                          <div>
                            <dt className="text-zinc-500 dark:text-zinc-400">Résultat</dt>
                            <dd>{OUTCOME_LABELS[entry.outcome.code]}</dd>
                          </div>
                          <div>
                            <dt className="text-zinc-500 dark:text-zinc-400">
                              {entry.outcome.evidence.categoryKind === "INCOME"
                                ? "Recettes du mois"
                                : "Dépenses du mois"}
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
                          Résultat non encore mesuré (mois en cours ou historique
                          incomplet).
                        </p>
                      )}

                      <div className="mt-3">
                        <RecommendationUndoButton
                          action={undoRecommendationAction}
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
    </section>
  );
}
