import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge, Card, Notice, PageHeader } from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requirePermission } from "@/lib/auth/guard";
import { formatInstant } from "@/lib/dates";
import { getAiConnectionDeletionImpact } from "@/modules/ai-costs/connections.repository";
import { hasModule } from "@/modules/catalog/catalog";
import { deleteAiConnectionAction } from "../../actions";

export const dynamic = "force-dynamic";

/** Two-step deletion preview for one AI provider connection (M18-05). */
export default async function DeleteAiConnectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePermission("manage-credentials");
  if (!hasModule(user.workspace, "ai-costs")) {
    return <ModuleDisabled moduleKey="ai-costs" workspace={user.workspace} />;
  }

  const { id } = await params;
  const impact = await getAiConnectionDeletionImpact(user.workspace.id, id);
  if (!impact) notFound();
  const query = await searchParams;

  return (
    <>
      <PageHeader
        title="Supprimer la connexion fournisseur IA"
        description={`${impact.connection.provider}${impact.connection.accountLabel ? ` · ${impact.connection.accountLabel}` : ""}${impact.connection.instanceUrl ? ` · ${impact.connection.instanceUrl}` : ""}`}
      />

      {query.status === "unconfirmed" ? (
        <Notice tone="warning">
          Cochez la case de confirmation pour supprimer définitivement la connexion.
        </Notice>
      ) : null}

      <Notice tone="warning">
        Suppression irréversible : la clé chiffrée est détruite via la révocation M11-05
        puis la ligne de connexion est effacée. Pensez aussi à révoquer la clé dans la
        console du fournisseur. Les coûts et usages déjà importés restent enregistrés.
      </Notice>

      <Card title="Impact de la suppression">
        <div className="flex flex-col gap-3 text-sm">
          <p>
            État actuel :{" "}
            <Badge tone={impact.connection.status === "REVOKED" ? "neutral" : impact.connection.status === "VALID" ? "positive" : "negative"}>
              {impact.connection.status}
            </Badge>{" "}
            · clé stockée : {impact.connection.hasCredential ? "oui" : "non"}
            {impact.connection.revokedAt ? ` · révoquée le ${formatInstant(impact.connection.revokedAt)}` : ""}
          </p>
          <div>
            <h2 className="mb-1 font-medium">Sera supprimé</h2>
            <p>Ligne de connexion fournisseur : {impact.deleted.connection}</p>
          </div>
          <div>
            <h2 className="mb-1 font-medium">Sera conservé</h2>
            <ul className="grid gap-1 sm:grid-cols-2">
              <li className="flex justify-between gap-2">
                <span>Lignes de coût importées</span>
                <span className="tabular-nums">{impact.kept.costLines}</span>
              </li>
              <li className="flex justify-between gap-2">
                <span>Lignes d&apos;usage importées</span>
                <span className="tabular-nums">{impact.kept.usageLines}</span>
              </li>
            </ul>
          </div>
        </div>
      </Card>

      <Card title="Confirmer la suppression">
        <form action={deleteAiConnectionAction} className="flex flex-wrap items-center gap-3">
          <input type="hidden" name="connectionId" value={impact.connection.id} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="confirm" value="yes" required />
            Je confirme la révocation de la clé et la suppression définitive de cette connexion.
          </label>
          <button
            type="submit"
            className="rounded-md border border-rose-300 px-3 py-1.5 text-sm text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950"
          >
            Supprimer définitivement
          </button>
          <Link href="/ai-costs/connections" className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-700">
            Annuler
          </Link>
        </form>
      </Card>
    </>
  );
}
