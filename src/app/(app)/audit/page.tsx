import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { requireUser } from "@/lib/auth/guard";
import { formatInstant } from "@/lib/dates";
import {
  AUDIT_ACTIONS,
  AUDIT_RETENTION_DAYS,
  isAuditAction,
  type AuditAction,
  type AuditEntityType,
  type AuditOutcome,
} from "@/modules/audit/domain";
import { AUDIT_EVENT_PAGE_SIZE, listAuditEvents } from "@/modules/audit/repository";
import { viewerOf } from "@/modules/identity/scope";

// A trail read at request time: a cached page would hide what just happened.
export const dynamic = "force-dynamic";

const ACTION_LABELS: Record<AuditAction, string> = {
  "export.transactions": "Export des opérations",
  "export.properties": "Export des biens",
  "export.budgets": "Export des budgets",
  "export.goals": "Export des objectifs",
  "export.alerts": "Export des alertes",
  "export.summary": "Export de la synthèse de situation",
  "auth.sign_in": "Connexion",
  "auth.sign_in_refused": "Connexion refusée",
  "auth.sign_out": "Déconnexion",
  "auth.password_change": "Mot de passe modifié",
  "auth.password_change_refused": "Changement de mot de passe refusé",
  "auth.session_revoke": "Session révoquée",
  "transaction.create": "Opération créée",
  "transaction.update": "Opération modifiée",
  "transaction.delete": "Opération supprimée",
  "transaction.transfer": "Virement enregistré",
  "transaction.reconcile": "Pointage modifié",
  "transaction.salary_book": "Salaire enregistré",
  "account.create": "Compte créé",
  "account.update": "Compte modifié",
  "account.archive": "Compte archivé ou réactivé",
  "budget.create": "Budget créé",
  "budget.update": "Budget modifié",
  "budget.delete": "Budget supprimé",
  "budget.copy": "Budgets copiés",
  "goal.create": "Objectif créé",
  "goal.update": "Objectif modifié",
  "goal.delete": "Objectif supprimé",
  "goal.contribution_create": "Versement enregistré",
  "goal.contribution_delete": "Versement supprimé",
  "category.merge": "Catégories fusionnées",
  "category.delete": "Catégorie supprimée",
  "revenue.invoice": "Facture enregistrée",
  "revenue.credit_note": "Avoir enregistré",
  "revenue.payment": "Encaissement enregistré",
  "revenue.refund": "Remboursement enregistré",
  "revenue.write_off": "Mise en perte enregistrée",
  "business_expense.create": "Charge récurrente créée",
  "business_expense.delete": "Charge récurrente supprimée",
  "project_mapping.create": "Règle dépôt → projet ajoutée",
  "project_mapping.delete": "Règle dépôt → projet supprimée",
  "cost.import": "Import CSV de coûts",
  "cost.allocate": "Coûts répartis",
  "cost.finalize": "Coûts validés",
  "loan.create": "Prêt créé",
  "loan.update": "Prêt modifié",
  "loan.archive": "Prêt archivé",
  "loan.restore": "Prêt restauré",
  "cost.invoice_create": "Facture fournisseur saisie",
  "cost.invoice_delete": "Facture fournisseur supprimée",
  "rate.write": "Taux horaire enregistré",
  "rate.billing_write": "Tarif client enregistré",
  "rate.internal_write": "Coût interne enregistré",
  "ci_rate.write": "Tarif de minute CI enregistré",
  "time_person.mapping_write": "Correspondance de temps enregistrée",
  "time_person.mapping_delete": "Correspondance de temps supprimée",
  "alert_rules.save": "Règles d'alerte enregistrées",
  "ai_budget.create": "Budget IA enregistré",
  "ai_budget.delete": "Budget IA supprimé",
  "agent.policy_write": "Politique d'agent enregistrée",
  "agent.ceiling_write": "Plafond d'agent modifié",
  "agent.override_create": "Exception d'agent enregistrée",
  "ai_subscription.create": "Abonnement IA enregistré",
  "ai_subscription.cancel": "Abonnement IA résilié",
  "estimate.version_create": "Version de devis créée",
  "estimate.approve": "Version de devis approuvée",
  "quote.create": "Devis créé",
  "quote.update": "Devis modifié",
  "quote.duplicate": "Devis dupliqué",
  "quote.delete": "Devis supprimé",
  "quote.pdf": "PDF de devis téléchargé",
  "quote.export": "Export JSON des devis",
  "quote.import": "Import JSON des devis",
  "quote.settings_write": "Paramètres d'émetteur enregistrés",
  "module.enable": "Module activé",
  "module.disable": "Module désactivé",
  "workspace.invite": "Invitation envoyée",
  "workspace.invitation_revoke": "Invitation révoquée",
  "workspace.invitation_accept": "Invitation acceptée",
  "workspace.member_remove": "Membre retiré",
  "workspace.member_role_change": "Rôle modifié",
  "workspace.ownership_transfer": "Propriété transférée",
  "integration.connect": "Connexion d'intégration",
  "integration.sync": "Synchronisation",
  "bank.connect": "Connexion bancaire",
  "bank.reauthorize": "Réautorisation bancaire",
  "bank.disconnect": "Déconnexion bancaire",
  "bank.sync": "Synchronisation bancaire",
  "bank.access_refused": "Accès bancaire refusé",
  "bank.link_account": "Compte bancaire lié",
  "bank.unlink_account": "Compte bancaire délié",
  "ai_connection.connect": "Clé IA connectée",
  "ai_connection.rotate": "Clé IA remplacée",
  "ai_connection.validate": "Clé IA testée",
  "ai_connection.revoke": "Clé IA révoquée",
  "billing_connection.connect": "Clé Stripe connectée",
  "billing_connection.rotate": "Clé Stripe remplacée",
  "billing_connection.validate": "Clé Stripe testée",
  "billing_connection.revoke": "Clé Stripe révoquée",
  "billing.sync": "Synchronisation de facturation",
  "billing_match.confirm": "Suggestion de rapprochement confirmée",
  "billing_match.dismiss": "Suggestion de rapprochement écartée",
  "project_estimate.record": "Estimé de reste à faire enregistré",
  "project_forecast.override": "Coût final surchargé",
  "project_forecast.override_revoke": "Surcharge de coût final retirée",
  "unbilled.link_invoice": "Facture rattachée à une période fusionnée",
  "unbilled.dismiss": "Période fusionnée écartée",
  "unbilled.draft": "Brouillon d'action de facturation enregistré",
  "backup.run": "Sauvegarde",
  "restore.run": "Restauration",
};

const ENTITY_LABELS: Record<AuditEntityType, string> = {
  EXPORT: "Export",
  SESSION: "Session",
  USER: "Compte",
  TRANSACTION: "Opération",
  TRANSFER: "Virement",
  ACCOUNT: "Compte",
  BUDGET: "Budget",
  GOAL: "Objectif",
  CATEGORY: "Catégorie",
  REVENUE_DOCUMENT: "Document de revenu",
  BILLING_INVOICE: "Facture importée",
  SALARY_RATE: "Taux horaire",
  BILLING_RATE: "Tarif client",
  INTERNAL_COST_RATE: "Coût interne",
  CI_RATE: "Tarif de minute CI",
  TIME_PERSON_MAPPING: "Correspondance de temps",
  BUSINESS_EXPENSE: "Charge récurrente",
  PROJECT_MAPPING: "Règle dépôt → projet",
  PROJECT_ESTIMATE: "Estimé de reste à faire",
  PROJECT_FORECAST_OVERRIDE: "Surcharge de coût final",
  UNBILLED_WORK: "Travail à facturer",
  COST_IMPORT: "Import de coûts",
  COST_ENTRY: "Coût",
  LOAN: "Prêt",
  PROVIDER_INVOICE: "Facture fournisseur",
  ESTIMATE: "Devis",
  QUOTE: "Devis",
  QUOTE_SETTINGS: "Paramètres de devis",
  MODULE: "Module",
  ALERT_RULE: "Règle d'alerte",
  AI_BUDGET: "Budget IA",
  AGENT_POLICY: "Politique d'agent",
  AGENT_OVERRIDE: "Exception d'agent",
  AI_SUBSCRIPTION: "Abonnement IA",
  INVITATION: "Invitation",
  INTEGRATION: "Intégration",
  BANK_CONNECTION: "Connexion bancaire",
  OPERATION: "Opération système",
};

const OUTCOMES: Record<AuditOutcome, { label: string; tone: "positive" | "warning" | "negative" }> = {
  SUCCESS: { label: "Succès", tone: "positive" },
  REFUSED: { label: "Refusé", tone: "warning" },
  FAILED: { label: "Échec", tone: "negative" },
};

/**
 * « Journal » — the append-only audit trail, read-only.
 *
 * Codes, counts, calendar days and entity references only: the metadata was already
 * redacted when the row was written. There is no control here that edits or deletes an
 * entry, and no Server Action exists to do so.
 */
export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  const params = await searchParams;
  const requested = typeof params.action === "string" ? params.action : null;
  const actionFilter = isAuditAction(requested) ? requested : null;
  // A page cursor is an entry id; anything else starts from the most recent entry.
  const requestedBefore = typeof params.before === "string" ? params.before : null;
  const before =
    requestedBefore !== null && /^[A-Za-z0-9_-]{1,64}$/.test(requestedBefore)
      ? requestedBefore
      : null;

  const entries = await listAuditEvents(viewerOf(user), {
    action: actionFilter,
    before,
  });

  const pageHref = (next: { action?: AuditAction | null; before?: string | null }) => {
    const search = new URLSearchParams();
    if (next.action) search.set("action", next.action);
    if (next.before) search.set("before", next.before);
    const query = search.toString();
    return query ? `/audit?${query}` : "/audit";
  };

  return (
    <>
      <PageHeader
        title="Journal d'audit"
        description={
          actionFilter
            ? `Derniers événements « ${ACTION_LABELS[actionFilter]} », du plus récent au plus ancien.`
            : `Derniers événements de sécurité et de modification des données, du plus récent au plus ancien. Les changements d'une donnée privée ne sont visibles que par son auteur ; un événement de donnée sans portée connue est masqué. Conservation : ${AUDIT_RETENTION_DAYS} jours.`
        }
      />

      <Card
        title="Filtrer"
        description="Le journal ne contient ni montant, ni libellé, ni jeton, ni mot de passe : uniquement des codes, des références et des compteurs. Les événements sur un compte, une opération, un budget ou un objectif portent leur portée : partagés et en lecture seule sont visibles par tous, privés seulement par leur auteur."
      >
        <form method="get" className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Action</span>
            <select
              name="action"
              defaultValue={actionFilter ?? ""}
              className="rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            >
              <option value="">Toutes les actions</option>
              {AUDIT_ACTIONS.map((action) => (
                <option key={action} value={action}>
                  {ACTION_LABELS[action]}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            Afficher
          </button>
          {actionFilter ? (
            <a
              href="/audit"
              className="rounded-md px-3 py-1.5 text-sm underline-offset-4 hover:underline"
            >
              Retirer le filtre
            </a>
          ) : null}
        </form>
      </Card>

      <Card
        title="Événements"
        description={`Au plus ${AUDIT_EVENT_PAGE_SIZE} lignes ; les plus anciennes sont supprimées par la tâche de conservation.`}
      >
        {entries.length === 0 ? (
          <EmptyState
            title="Aucun événement"
            description={
              actionFilter
                ? "Aucune entrée pour cette action. Retirez le filtre pour voir le journal complet."
                : "Le journal se remplit à la prochaine connexion ou au prochain changement de données."
            }
          />
        ) : (
          <TableShell caption="Journal d'audit">
            <thead>
              <tr>
                <th className={thClass}>Date</th>
                <th className={thClass}>Action</th>
                <th className={thClass}>Référence</th>
                <th className={thClass}>Résultat</th>
                <th className={thClass}>Acteur</th>
                <th className={thClass}>Détails</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const outcome = OUTCOMES[entry.outcome];
                const details = Object.entries(entry.metadata)
                  .map(([key, value]) => `${key} : ${String(value)}`)
                  .join(" · ");

                return (
                  <tr key={entry.id}>
                    <td className={tdClass}>{formatInstant(entry.createdAt)}</td>
                    <td className={tdClass}>
                      <span className="font-medium">{ACTION_LABELS[entry.action]}</span>
                      <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                        {entry.action}
                      </span>
                    </td>
                    <td className={tdClass}>
                      {ENTITY_LABELS[entry.entityType]}
                      {entry.entityId ? (
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          {entry.entityId}
                        </span>
                      ) : null}
                    </td>
                    <td className={tdClass}>
                      <Badge tone={outcome.tone}>{outcome.label}</Badge>
                    </td>
                    <td className={tdClass}>
                      {entry.actorId === null
                        ? "Système"
                        : entry.actorId === user.id
                          ? "Vous"
                          : entry.actorId}
                    </td>
                    <td className={tdClass}>{details || "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </TableShell>
        )}

        {before || entries.length === AUDIT_EVENT_PAGE_SIZE ? (
          <div className="mt-4 flex flex-wrap gap-4 text-sm">
            {before ? (
              <a
                href={pageHref({ action: actionFilter })}
                className="underline-offset-4 hover:underline"
              >
                Revenir aux événements les plus récents
              </a>
            ) : null}
            {entries.length === AUDIT_EVENT_PAGE_SIZE ? (
              <a
                href={pageHref({ action: actionFilter, before: entries.at(-1)?.id })}
                className="underline-offset-4 hover:underline"
              >
                Événements plus anciens
              </a>
            ) : null}
          </div>
        ) : null}
      </Card>
    </>
  );
}
