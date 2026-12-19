import Decimal from "decimal.js";
import {
  RecommendationControls,
  RecommendationUndoButton,
} from "@/components/recommendation-controls";
import {
  Badge,
  Card,
  EmptyState,
  Notice,
} from "@/components/ui";
import { formatInstant } from "@/lib/dates";
import { formatMoney, type Currency } from "@/lib/money";
import type {
  AcceptedCommercialIntervention,
  CommercialInterventionView,
} from "@/modules/micro-business/intervention-service";
import {
  INTERVENTION_LABELS,
  type InterventionDraftKind,
  type InterventionEvidence,
  type InterventionRecommendation,
} from "@/modules/micro-business/interventions";
import type { RecommendationConfidence } from "@/modules/recommendations/domain";
import {
  applyInterventionRecommendationAction,
  dismissInterventionRecommendationAction,
  snoozeInterventionRecommendationAction,
  undoInterventionRecommendationAction,
} from "../intervention-actions";

const CONFIDENCE_LABELS: Record<RecommendationConfidence, string> = {
  LOW: "Faible",
  MEDIUM: "Moyenne",
  HIGH: "Élevée",
};

const DRAFT_KIND_LABELS: Record<InterventionDraftKind, string> = {
  CHANGE_REQUEST: "Demande de modification",
  NOTE: "Note",
};

function money(amount: string, currency: Currency): string {
  return formatMoney({ amount: new Decimal(amount), currency });
}

function evidenceSubject(evidence: InterventionEvidence): string {
  return evidence.type === "RATE_REVIEW" ? evidence.clientName : evidence.projectName;
}

function EvidenceDetails({
  evidence,
  currency,
}: {
  evidence: InterventionEvidence;
  currency: Currency | null;
}) {
  const cells: { label: string; value: string }[] = [];
  const amount = (value: string) => (currency ? money(value, currency) : value);

  switch (evidence.type) {
    case "SCOPE_REVIEW":
      cells.push(
        { label: "Fenêtre", value: `${evidence.window.from} → ${evidence.window.to} (${evidence.window.days} jours)` },
        { label: "Seuil de marge", value: `${evidence.thresholds.marginPercent} %` },
        { label: "Revenu reconnu", value: amount(evidence.revenue) },
        { label: "Coût direct", value: amount(evidence.directCost) },
        { label: "Marge de contribution", value: amount(evidence.contributionMargin) },
        { label: "Taux de marge", value: `${evidence.marginPercent} %` },
        { label: "Échantillons", value: `${evidence.revenueDocuments} facture(s) reconnue(s), ${evidence.costEntries} entrée(s) de coût direct` },
      );
      break;
    case "RATE_REVIEW":
      cells.push(
        { label: "Mois applicable", value: evidence.monthKey },
        { label: "Règle", value: "Tarif client strictement inférieur au coût interne chargé" },
        { label: "Tarif client", value: amount(evidence.billingRate) },
        { label: "Coût interne chargé", value: amount(evidence.internalCostRate) },
        { label: "Écart horaire", value: amount(evidence.difference) },
        { label: "Sous le coût interne", value: `${evidence.belowPercent} %` },
        { label: "Fenêtre", value: `${evidence.window.from} → ${evidence.window.to} (${evidence.window.days} jours)` },
      );
      break;
    case "BILLING_ACTION":
      cells.push(
        { label: "Seuil de retard", value: `${evidence.thresholds.overdueMinDays} jours` },
        { label: "Au", value: evidence.asOf },
        { label: "Factures échues", value: String(evidence.overdueInvoiceCount) },
        { label: "Solde restant", value: amount(evidence.totalOutstanding) },
        { label: "Retard maximal", value: `${evidence.maxOverdueDays} jours` },
        { label: "Fenêtre", value: `${evidence.window.from} → ${evidence.window.to} (${evidence.window.days} jours)` },
      );
      break;
    case "CHANGE_REQUEST":
      cells.push(
        { label: "Seuil", value: `${evidence.thresholds.minExtraCycles} cycle(s) de revue supplémentaires` },
        { label: "Cycles supplémentaires", value: String(evidence.extraCycles) },
        { label: "Pull requests concernées", value: String(evidence.repeatedPrs) },
        { label: "Commits de reprise", value: String(evidence.reworkCommits) },
        { label: "Reprise inconnue", value: `${evidence.reworkUnknownPrs} pull request(s)` },
        { label: "Fenêtre", value: `${evidence.window.from} → ${evidence.window.to} (${evidence.window.days} jours)` },
      );
      break;
    case "DELIVERY_INTERVENTION":
      cells.push(
        { label: "Seuil", value: `${evidence.thresholds.minDistinctSignals} signaux distincts` },
        { label: "Signaux distincts", value: String(evidence.distinctSignals) },
        { label: "Revers", value: String(evidence.revertSignals) },
        { label: "Défauts", value: String(evidence.defectSignals) },
        { label: "Rollbacks", value: String(evidence.rollbackSignals) },
        { label: "Fenêtre", value: `${evidence.window.from} → ${evidence.window.to} (${evidence.window.days} jours)` },
      );
      break;
  }

  return (
    <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4">
      {cells.map((cell) => (
        <div key={cell.label}>
          <dt className="text-zinc-500 dark:text-zinc-400">{cell.label}</dt>
          <dd className="tabular-nums">{cell.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function RecommendationCard({
  recommendation,
}: {
  recommendation: InterventionRecommendation;
}) {
  const evidence = recommendation.evidence;
  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium">
          {INTERVENTION_LABELS[recommendation.intervention]} · {evidenceSubject(evidence)}{" "}
          <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
            {recommendation.currency ?? "—"} · Confiance{" "}
            {CONFIDENCE_LABELS[recommendation.confidence]}
          </span>
        </p>
      </div>
      <EvidenceDetails evidence={evidence} currency={recommendation.currency} />
      <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
        Constat déterministe sur la fenêtre indiquée ; accepter enregistre la décision et
        crée un brouillon à relire, rien n&apos;est envoyé.
      </p>
      <div className="mt-3">
        <RecommendationControls
          actions={[
            {
              key: "accept",
              label: "Accepter",
              primary: true,
              action: applyInterventionRecommendationAction,
              input: {
                subjectKey: recommendation.subjectKey,
                observedValue: recommendation.proposedAction.observedValue,
              },
            },
            {
              key: "dismiss",
              label: "Ignorer",
              action: dismissInterventionRecommendationAction,
              input: { subjectKey: recommendation.subjectKey },
            },
            {
              key: "snooze-7",
              label: "Reporter 7 j",
              action: snoozeInterventionRecommendationAction,
              input: { subjectKey: recommendation.subjectKey, days: 7 },
            },
            {
              key: "snooze-30",
              label: "Reporter 30 j",
              action: snoozeInterventionRecommendationAction,
              input: { subjectKey: recommendation.subjectKey, days: 30 },
            },
          ]}
        />
      </div>
    </div>
  );
}

function AcceptedCard({ entry }: { entry: AcceptedCommercialIntervention }) {
  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium">
          {INTERVENTION_LABELS[entry.intervention]} · {evidenceSubject(entry.evidence)}
        </p>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          Acceptée le {formatInstant(entry.decidedAt)}
        </p>
      </div>

      {entry.draft ? (
        <div className="mt-3 rounded-md bg-zinc-50 p-3 dark:bg-zinc-900">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="neutral">{DRAFT_KIND_LABELS[entry.draft.kind]}</Badge>
            <span className="text-sm font-medium">{entry.draft.title}</span>
          </div>
          <pre className="mt-2 whitespace-pre-wrap font-sans text-xs text-zinc-700 dark:text-zinc-300">
            {entry.draft.body}
          </pre>
          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            Brouillon enregistré : aucun envoi automatique au client ni à un fournisseur.
          </p>
        </div>
      ) : (
        <Notice tone="warning">
          Brouillon lié introuvable : l&apos;acceptation ne peut pas être annulée.
        </Notice>
      )}

      <div className="mt-3">
        <RecommendationUndoButton
          action={undoInterventionRecommendationAction}
          input={{ id: entry.id }}
        />
      </div>
    </div>
  );
}

/**
 * « Interventions » tab of the micro-business page (M17-05): threshold-driven
 * commercial suggestions, their evidence and the draft records created by acceptance.
 * Read-only advice; nothing is sent. Access is gated upstream (permission + manager).
 */
export function InterventionSection({ view }: { view: CommercialInterventionView }) {
  const unavailable = view.unavailable;
  return (
    <div className="flex flex-col gap-4">
      <Notice tone="info">
        Suggestions commerciales déterministes sur une fenêtre glissante de{" "}
        {view.window.days} jours se terminant le {view.window.to} (du {view.window.from}
        ). Aucun envoi automatique ni recommandation financière ou fiscale : accepter
        enregistre la décision et crée un brouillon à relire manuellement.
      </Notice>

      {unavailable.scope || unavailable.billing || unavailable.changeRequest || unavailable.delivery ? (
        <Notice tone="warning">
          Certaines lectures sont tronquées ou trop volumineuses : les constats concernés
          ne sont pas calculés sur des données partielles
          {unavailable.scope ? " (revue de périmètre)" : ""}
          {unavailable.billing ? " (action de facturation)" : ""}
          {unavailable.changeRequest ? " (demande de modification)" : ""}
          {unavailable.delivery ? " (revue de livraison)" : ""}.
        </Notice>
      ) : null}
      {unavailable.agentsDisabled ? (
        <Notice tone="info">
          Module Agents inactif : la revue de livraison (signaux de reprise) n&apos;est pas
          calculée.
        </Notice>
      ) : null}

      <Card
        title="Suggestions d'intervention"
        description={`Seuils documentés : marge de contribution < 20 % ; tarif client strictement inférieur au coût interne chargé ; facture échue ≥ 30 jours ; ≥ 2 cycles de revue supplémentaires ; ≥ 2 signaux de reprise distincts.`}
      >
        {view.recommendations.length === 0 ? (
          <EmptyState
            title="Aucune suggestion commerciale"
            description="Aucun seuil documenté n'est franchi sur les données disponibles et complètes pour la fenêtre."
          />
        ) : (
          <div className="flex flex-col gap-4">
            {view.recommendations.map((recommendation) => (
              <RecommendationCard
                key={recommendation.subjectKey}
                recommendation={recommendation}
              />
            ))}
          </div>
        )}
      </Card>

      {view.accepted.length > 0 ? (
        <Card
          title="Décisions acceptées et brouillons"
          description="Chaque acceptation crée un brouillon (demande de modification ou note) conservé ici ; annuler l'acceptation supprime ce brouillon."
        >
          <div className="flex flex-col gap-4">
            {view.accepted.map((entry) => (
              <AcceptedCard key={entry.id} entry={entry} />
            ))}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
