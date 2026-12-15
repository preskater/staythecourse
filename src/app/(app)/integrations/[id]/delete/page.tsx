import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, Notice, PageHeader } from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requirePermission } from "@/lib/auth/guard";
import { hasModule } from "@/modules/catalog/catalog";
import { describeInstance } from "@/modules/integrations/domain";
import { getIntegrationDeletionImpact } from "@/modules/integrations/repository";
import { deleteConnectionAction } from "../../actions";

export const dynamic = "force-dynamic";

/**
 * Two-step deletion preview for one provider connection (M18-05).
 * Nothing is deleted here: the server action re-computes the impact and requires the
 * confirmation checkbox, the manage-credentials permission and the workspace scope.
 */
export default async function DeleteIntegrationConnectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePermission("manage-credentials");
  if (!hasModule(user.workspace, "development")) {
    return <ModuleDisabled moduleKey="development" workspace={user.workspace} />;
  }

  const { id } = await params;
  const impact = await getIntegrationDeletionImpact(user.workspace.id, id);
  if (!impact) notFound();
  const query = await searchParams;
  const unconfirmed = query.status === "unconfirmed";

  const deleted: [string, number][] = [
    ["Projets suivis", impact.deleted.projects],
    ["Issues et pull requests", impact.deleted.issues],
    ["Jalons", impact.deleted.milestones],
    ["Pull/merge requests", impact.deleted.pullRequests],
    ["Releases", impact.deleted.releases],
    ["Déploiements", impact.deleted.deployments],
    ["Runs CI", impact.deleted.ciRuns],
    ["Jobs CI", impact.deleted.ciJobs],
    ["Facturation Actions", impact.deleted.actionsBilling],
    ["Usage Actions", impact.deleted.actionsUsage],
    ["Usage CI", impact.deleted.ciUsage],
    ["Tarifs de minutes CI", impact.deleted.ciMinuteRates],
    ["Temps canoniques", impact.deleted.timeEntries],
    ["Temps fournisseur", impact.deleted.timeEntrySnapshots],
    ["Cache fournisseur", impact.deleted.cacheEntries],
    ["Historique de synchronisation", impact.deleted.syncRuns],
  ];

  return (
    <>
      <PageHeader
        title="Supprimer la connexion d'intégration"
        description={`${impact.connection.provider} · ${describeInstance(impact.connection.provider, impact.connection.instanceUrl)}`}
      />

      {unconfirmed ? (
        <Notice tone="warning">
          Cochez la case de confirmation pour supprimer définitivement la connexion.
        </Notice>
      ) : null}

      <Notice tone="warning">
        Suppression irréversible : le jeton stocké est détruit et les données fournisseur
        de cette connexion sont effacées. Aucune écriture financière n&apos;est supprimée.
        Si vous ne l&apos;avez pas déjà fait, révoquez aussi ce jeton dans la console du
        fournisseur : l&apos;application ne dispose que d&apos;un accès en lecture et ne peut
        pas le révoquer à votre place.
      </Notice>

      <Card title="Impact de la suppression">
        <div className="flex flex-col gap-4 text-sm">
          <div>
            <h2 className="mb-1 font-medium">Sera supprimé ({impact.deletedTotal} ligne(s))</h2>
            <ul className="grid gap-1 sm:grid-cols-2">
              {deleted.map(([label, count]) => (
                <li key={label} className="flex justify-between gap-2">
                  <span>{label}</span>
                  <span className="tabular-nums">{count}</span>
                </li>
              ))}
              <li className="flex justify-between gap-2">
                <span>Liaisons run d&apos;agent → pull request</span>
                <span className="tabular-nums">{impact.agentRunLinksRemoved}</span>
              </li>
            </ul>
          </div>
          <div>
            <h2 className="mb-1 font-medium">Sera conservé</h2>
            <ul className="grid gap-1 sm:grid-cols-2">
              <li className="flex justify-between gap-2">
                <span>Entrées du registre des coûts</span>
                <span className="tabular-nums">{impact.kept.costEntries}</span>
              </li>
              <li className="flex justify-between gap-2">
                <span>Runs d&apos;agents (métadonnées)</span>
                <span className="tabular-nums">{impact.kept.agentRuns}</span>
              </li>
            </ul>
          </div>
        </div>
      </Card>

      <Card title="Confirmer la suppression">
        <form action={deleteConnectionAction} className="flex flex-wrap items-center gap-3">
          <input type="hidden" name="connectionId" value={impact.connection.id} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="confirm" value="yes" required />
            Je confirme la suppression définitive de cette connexion et de ses données fournisseur.
          </label>
          <button
            type="submit"
            className="rounded-md border border-rose-300 px-3 py-1.5 text-sm text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950"
          >
            Supprimer définitivement
          </button>
          <Link href="/integrations" className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-700">
            Annuler
          </Link>
        </form>
      </Card>
    </>
  );
}
