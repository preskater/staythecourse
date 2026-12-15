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
import { requirePermission } from "@/lib/auth/guard";
import { formatInstant } from "@/lib/dates";
import { describeInstance } from "@/modules/integrations/domain";
import {
  CONTENT_RETENTION_DAYS,
  effectiveConnectionConsent,
} from "@/modules/privacy/domain";
import { readConsentState } from "@/modules/privacy/repository";
import {
  effectiveRetentionDays,
  formatRetentionDays,
  RETENTION_POLICIES,
} from "@/modules/retention/domain";
import { listRetentionOverrides } from "@/modules/retention/repository";
import {
  ConnectionConsentButton,
  DeleteCapturedContentButton,
  RetentionPolicyForm,
  WorkspaceConsentButton,
} from "./privacy-controls";

export const dynamic = "force-dynamic";

function StateBadge({ enabled }: { enabled: boolean }) {
  return <Badge tone={enabled ? "positive" : "neutral"}>{enabled ? "Activé" : "Désactivé"}</Badge>;
}

/**
 * « Confidentialité » — telemetry content consent (M18-03).
 *
 * Metadata-only is the default everywhere. Prompt/completion content is captured only
 * with the workspace owner's explicit consent; disabling it deletes captured content
 * immediately. States and counts are visible to developer readers; the captured text
 * itself is never rendered here or anywhere else.
 */
export default async function PrivacyPage() {
  const user = await requirePermission("read-developer");
  const isOwner = user.workspace.role === "OWNER";
  const [state, overrides] = await Promise.all([
    readConsentState(user.workspace.id),
    listRetentionOverrides(user.workspace.id),
  ]);
  const overrideMap = new Map<string, number | null>(
    overrides.map((row) => [row.dataClass, row.retentionDays]),
  );

  return (
    <>
      <PageHeader
        title="Confidentialité"
        description={`Télémétrie de développement de l'espace « ${user.workspace.name} ». Métadonnées uniquement par défaut ; le contenu (prompt, complétion) n'est capturé qu'avec un consentement explicite et n'est jamais affiché.`}
      />

      {!isOwner ? (
        <Notice tone="info">
          Seul le propriétaire de l&apos;espace peut modifier le consentement ou supprimer
          le contenu capturé. Vous consultez l&apos;état actuel.
        </Notice>
      ) : null}

      <Card
        title="Consentement de l'espace"
        description="Porte d'entrée de la capture de contenu : désactivée par défaut. La désactiver supprime immédiatement tout le contenu capturé de cet espace."
        actions={
          isOwner ? (
            <WorkspaceConsentButton
              enabled={state.workspaceConsent}
              capturedCount={state.capturedContent.count}
            />
          ) : null
        }
      >
        <div className="flex flex-col gap-2 text-sm text-zinc-700 dark:text-zinc-300">
          <p>
            <StateBadge enabled={state.workspaceConsent} />
          </p>
          <p>
            Les runs d&apos;agents, les connexions de dépôts et les coûts ne stockent que des
            métadonnées (temps, compteurs, identifiants, liens). Un contenu n&apos;est
            accepté à l&apos;ingestion que si ce consentement est actif ; sinon le lot est
            refusé sans rien écrire.
          </p>
        </div>
      </Card>

      <Card
        title="Contenu capturé"
        description={`Stocké à part des métadonnées et jamais affiché. Supprimé automatiquement au-delà de la fenêtre « Contenu capturé » (${CONTENT_RETENTION_DAYS} jours par défaut, réglable dans Rétention des données).`}
        actions={isOwner ? <DeleteCapturedContentButton count={state.capturedContent.count} /> : null}
      >
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              Entrées conservées
            </dt>
            <dd className="mt-0.5 font-medium">{state.capturedContent.count}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              Dernière capture
            </dt>
            <dd className="mt-0.5 font-medium">
              {state.capturedContent.lastCapturedAt
                ? formatInstant(state.capturedContent.lastCapturedAt)
                : "Aucune"}
            </dd>
          </div>
        </dl>
      </Card>

      <Card
        title="Rétention des données"
        description="Chaque classe de données a sa propre fenêtre. La purge s'exécute manuellement avec npm run db:cleanup (--dry-run pour simuler, --include-financial pour autoriser les écritures financières)."
      >
        <div className="flex flex-col gap-4">
          {RETENTION_POLICIES.map((definition) => {
            const hasOverride = overrideMap.has(definition.key);
            const override = overrideMap.get(definition.key);
            const effective = effectiveRetentionDays(definition.key, overrideMap);
            return (
              <div key={definition.key} className="flex flex-col gap-1 border-b border-zinc-100 pb-3 last:border-b-0 last:pb-0 dark:border-zinc-800">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  {definition.label}
                  <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                    {definition.groupLabel}
                  </span>
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  Défaut : {formatRetentionDays(definition.defaultDays)} · Actuel :{" "}
                  {formatRetentionDays(effective)}
                  {hasOverride ? " (personnalisé)" : ""}
                </p>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">{definition.consequence}</p>
                {isOwner ? (
                  <RetentionPolicyForm
                    dataClass={definition.key}
                    defaultDays={definition.defaultDays}
                    override={hasOverride ? override : undefined}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      </Card>

      <Card
        title="Consentement par connexion"
        description="Le consentement effectif d'une connexion exige le consentement de l'espace et celui de la connexion. Un contenu ingéré avec l'identifiant d'une connexion est refusé sans les deux."
      >
        {state.integrationConnections.length === 0 && state.aiConnections.length === 0 ? (
          <EmptyState
            title="Aucune connexion"
            description="Connectez un dépôt ou un fournisseur IA pour voir et gérer son consentement."
          />
        ) : (
          <div className="flex flex-col gap-4">
            {state.integrationConnections.length > 0 ? (
              <TableShell caption="Connexions d'intégration">
                <thead>
                  <tr>
                    <th className={thClass}>Connexion</th>
                    <th className={thClass}>Consentement de la connexion</th>
                    <th className={thClass}>Consentement effectif</th>
                    {isOwner ? <th className={thClass}>Action</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {state.integrationConnections.map((connection) => (
                    <tr key={connection.id}>
                      <td className={tdClass}>
                        <span className="font-medium">{connection.provider}</span>
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          {describeInstance(
                            connection.provider as "GITHUB" | "GITLAB",
                            connection.instanceUrl,
                          )}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <StateBadge enabled={connection.contentCaptureConsent} />
                      </td>
                      <td className={tdClass}>
                        <StateBadge
                          enabled={effectiveConnectionConsent(
                            state.workspaceConsent,
                            connection.contentCaptureConsent,
                          )}
                        />
                      </td>
                      {isOwner ? (
                        <td className={tdClass}>
                          <ConnectionConsentButton
                            kind="INTEGRATION"
                            connectionId={connection.id}
                            enabled={connection.contentCaptureConsent}
                          />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            ) : null}

            {state.aiConnections.length > 0 ? (
              <TableShell caption="Connexions de fournisseurs IA">
                <thead>
                  <tr>
                    <th className={thClass}>Connexion</th>
                    <th className={thClass}>Consentement de la connexion</th>
                    <th className={thClass}>Consentement effectif</th>
                    {isOwner ? <th className={thClass}>Action</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {state.aiConnections.map((connection) => (
                    <tr key={connection.id}>
                      <td className={tdClass}>
                        <span className="font-medium">{connection.provider}</span>
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          {connection.accountLabel ?? (connection.instanceUrl || "instance publique")}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <StateBadge enabled={connection.contentCaptureConsent} />
                      </td>
                      <td className={tdClass}>
                        <StateBadge
                          enabled={effectiveConnectionConsent(
                            state.workspaceConsent,
                            connection.contentCaptureConsent,
                          )}
                        />
                      </td>
                      {isOwner ? (
                        <td className={tdClass}>
                          <ConnectionConsentButton
                            kind="AI_CONNECTION"
                            connectionId={connection.id}
                            enabled={connection.contentCaptureConsent}
                          />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            ) : null}
          </div>
        )}
      </Card>
    </>
  );
}
