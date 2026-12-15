import Decimal from "decimal.js";
import {
  RecommendationControls,
  RecommendationUndoButton,
} from "@/components/recommendation-controls";
import { Card, EmptyState, Notice } from "@/components/ui";
import { formatInstant } from "@/lib/dates";
import { formatMoney, type Currency } from "@/lib/money";
import {
  ROUTING_ACCEPTANCE_TOLERANCE_POINTS,
  ROUTING_MIN_SAMPLE,
  ROUTING_MIN_SAVING_PERCENT,
  type ModelRoutingRecommendation,
  type RoutingOutcomeCode,
} from "@/modules/agents/routing";
import { readModelRoutingRecommendations } from "@/modules/agents/routing-service";
import { AGENT_TASK_TYPE_LABELS } from "@/modules/agents/taxonomy";
import type { Viewer } from "@/modules/identity/scope";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import {
  applyModelRoutingRecommendationAction,
  dismissModelRoutingRecommendationAction,
  snoozeModelRoutingRecommendationAction,
  undoModelRoutingRecommendationAction,
} from "./recommendation-actions";

const CONFIDENCE_LABELS: Record<RecommendationConfidence, string> = {
  LOW: "Faible",
  MEDIUM: "Moyenne",
  HIGH: "Élevée",
};

const OUTCOME_LABELS: Record<RoutingOutcomeCode, string> = {
  CONFIRMED: "Confirmé par les runs observés",
  NOT_CONFIRMED: "Non confirmé par les runs observés",
};

function money(amount: string, currency: Currency) {
  return formatMoney({ amount: new Decimal(amount), currency });
}

function decisionInput(recommendation: ModelRoutingRecommendation) {
  return {
    subjectKey: recommendation.subjectKey,
    fromCostPerSuccess: recommendation.proposedAction.fromCostPerSuccess,
    toCostPerSuccess: recommendation.proposedAction.toCostPerSuccess,
  };
}

/**
 * Model-routing opportunities (M17-03): inline section of the Agents page.
 *
 * Proposals compare equivalent task classes across the primary models declared by
 * agent versions; accepting records the decision only and changes no configuration.
 * Accepted routing decisions keep their observed outcome and an undo control. All
 * figures come from stored runs; nothing is guessed below the sample thresholds.
 */
export async function RoutingSection({
  viewer,
  canWrite,
}: {
  viewer: Viewer;
  canWrite: boolean;
}) {
  const read = await readModelRoutingRecommendations(viewer);
  const set = read.set;

  return (
    <Card
      title="Opportunités de routage de modèle"
      description={`Un run est attribué au modèle principal déclaré par la version de son agent (un run servi par un modèle de secours reste attribué au principal). Les classes de tâche équivalentes sont comparées par modèle : au moins ${ROUTING_MIN_SAMPLE} issues connues et ${ROUTING_MIN_SAMPLE} réussites avec coût connu de chaque côté, acceptation proposée au moins égale à l'actuelle moins ${ROUTING_ACCEPTANCE_TOLERANCE_POINTS} points, coût médian par réussite au moins ${ROUTING_MIN_SAVING_PERCENT} % plus bas. Accepter enregistre la décision sans modifier aucune configuration d'agent.`}
    >
      {read.truncated || set === null ? (
        <Notice tone="warning">
          L&apos;historique des runs dépasse la limite de lecture : aucune
          recommandation de routage n&apos;est calculée sur un historique partiel.
        </Notice>
      ) : (
        <>
          {set.recommendations.length === 0 ? (
            <EmptyState
              title="Aucune opportunité de routage"
              description={
                set.insufficientModels > 0
                  ? `${set.insufficientModels} groupe${set.insufficientModels > 1 ? "s" : ""} modèle · classe de tâche n'ont pas assez d'échantillons (${ROUTING_MIN_SAMPLE} minimum) ou aucune économie comparable n'est démontrée : aucune proposition n'est faite sur une base trop courte.`
                  : "Aucune économie de coût avec une acceptation comparable n'est démontrée par les runs stockés."
              }
            />
          ) : (
            <div className="flex flex-col gap-4">
              {set.recommendations.map((recommendation) => {
                const evidence = recommendation.evidence;
                const currency = recommendation.currency;
                const taskLabel = AGENT_TASK_TYPE_LABELS[recommendation.taskType];
                const fromLabel = `${recommendation.from.provider}/${recommendation.from.model}`;
                const toLabel = `${recommendation.to.provider}/${recommendation.to.model}`;

                return (
                  <div
                    key={recommendation.subjectKey}
                    className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="font-medium">
                        {taskLabel} · {fromLabel} → {toLabel}{" "}
                        <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                          {currency} · Confiance {CONFIDENCE_LABELS[recommendation.confidence]}
                        </span>
                      </p>
                      <p className="text-sm">
                        Économie par réussite :{" "}
                        <strong>{money(evidence.savingAmount, currency)}</strong> (
                        {evidence.savingPercent} %)
                      </p>
                    </div>

                    <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4">
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Acceptation — {fromLabel}
                        </dt>
                        <dd>
                          {evidence.from.acceptancePercent} % ({evidence.from.accepted}/
                          {evidence.from.knownOutcomes})
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Acceptation — {toLabel}
                        </dt>
                        <dd>
                          {evidence.to.acceptancePercent} % ({evidence.to.accepted}/
                          {evidence.to.knownOutcomes}) · écart{" "}
                          {evidence.acceptanceDeltaPoints} pts
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Coût médian par réussite — {fromLabel}
                        </dt>
                        <dd>
                          {money(evidence.from.costPerSuccess, currency)} (n=
                          {evidence.from.costSamples})
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Coût médian par réussite — {toLabel}
                        </dt>
                        <dd>
                          {money(evidence.to.costPerSuccess, currency)} (n=
                          {evidence.to.costSamples})
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Runs / versions — {fromLabel}
                        </dt>
                        <dd>
                          {evidence.from.runs} run(s) ·{" "}
                          {evidence.from.agentVersions.join(", ")}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Runs / versions — {toLabel}
                        </dt>
                        <dd>
                          {evidence.to.runs} run(s) · {evidence.to.agentVersions.join(", ")}
                        </dd>
                      </div>
                    </dl>

                    <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                      Seuils : {evidence.thresholds.minSample} issues connues et{" "}
                      {evidence.thresholds.minSample} réussites avec coût connu par modèle,
                      acceptation comparable à ±
                      {evidence.thresholds.acceptanceTolerancePoints} points, économie ≥{" "}
                      {evidence.thresholds.minSavingPercent} % ; aucune devise n&apos;est
                      convertie.
                    </p>

                    {canWrite ? (
                      <div className="mt-3">
                        <RecommendationControls
                          actions={[
                            {
                              key: "accept",
                              label: "Accepter",
                              primary: true,
                              action: applyModelRoutingRecommendationAction,
                              input: decisionInput(recommendation),
                            },
                            {
                              key: "dismiss",
                              label: "Ignorer",
                              action: dismissModelRoutingRecommendationAction,
                              input: { subjectKey: recommendation.subjectKey },
                            },
                            {
                              key: "snooze-7",
                              label: "Reporter 7 j",
                              action: snoozeModelRoutingRecommendationAction,
                              input: { subjectKey: recommendation.subjectKey, days: 7 },
                            },
                            {
                              key: "snooze-30",
                              label: "Reporter 30 j",
                              action: snoozeModelRoutingRecommendationAction,
                              input: { subjectKey: recommendation.subjectKey, days: 30 },
                            },
                          ]}
                        />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          {set.accepted.length > 0 ? (
            <div className="mt-8">
              <h4 className="mb-2 text-sm font-medium">Routages acceptés</h4>
              <p className="mb-3 max-w-prose text-xs text-zinc-500 dark:text-zinc-400">
                Une acceptation ne modifie aucune configuration : elle enregistre la
                décision. Le résultat observe les runs du modèle proposé ingérés après
                l&apos;acceptation ; c&apos;est une association, pas une causalité.
              </p>
              <div className="flex flex-col gap-3">
                {set.accepted.map((entry) => {
                  const currency = entry.currency;
                  const taskLabel = AGENT_TASK_TYPE_LABELS[entry.taskType];
                  return (
                    <div
                      key={entry.id}
                      className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <p className="font-medium">
                          {taskLabel} · {entry.from.provider}/{entry.from.model} →{" "}
                          {entry.to.provider}/{entry.to.model}{" "}
                          <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                            {currency} · Confiance {CONFIDENCE_LABELS[entry.confidence]}
                          </span>
                        </p>
                        <p className="text-sm">
                          Économie attendue :{" "}
                          {money(entry.evidence.savingAmount, currency)} (
                          {entry.evidence.savingPercent} %)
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
                              Acceptation observée
                            </dt>
                            <dd>
                              {entry.outcome.evidence.acceptancePercent} % (
                              {entry.outcome.evidence.accepted}/
                              {entry.outcome.evidence.knownOutcomes}) vs{" "}
                              {entry.outcome.evidence.baselineAcceptancePercent} %
                            </dd>
                          </div>
                          <div>
                            <dt className="text-zinc-500 dark:text-zinc-400">
                              Coût médian par réussite observé
                            </dt>
                            <dd>
                              {money(entry.outcome.evidence.costPerSuccess, currency)} (n=
                              {entry.outcome.evidence.costSamples}) vs{" "}
                              {money(entry.outcome.evidence.baselineCostPerSuccess, currency)}
                            </dd>
                          </div>
                        </dl>
                      ) : (
                        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                          Résultat non encore mesuré : moins de {ROUTING_MIN_SAMPLE} issues
                          connues ou moins de {ROUTING_MIN_SAMPLE} réussites avec coût connu
                          du modèle proposé depuis l&apos;acceptation.
                        </p>
                      )}

                      {canWrite ? (
                        <div className="mt-3">
                          <RecommendationUndoButton
                            action={undoModelRoutingRecommendationAction}
                            input={{ id: entry.id }}
                          />
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}
