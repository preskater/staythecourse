import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge, Card, Notice, PageHeader } from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requirePermission } from "@/lib/auth/guard";
import { formatInstant } from "@/lib/dates";
import {
  BANK_CONNECTION_STATUSES,
  isBankOwnerAllowed,
} from "@/modules/bank/domain";
import { getBankDeletionImpact } from "@/modules/bank/repository";
import { hasModule } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import { deleteBankConnectionAction } from "../../../bank-actions";

export const dynamic = "force-dynamic";

/** Two-step deletion preview for one bank connection (M18-05). */
export default async function DeleteBankConnectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePermission("write-financial");
  if (
    !isBankOwnerAllowed(user.workspace) ||
    !hasPermission(user.workspace, "manage-credentials")
  ) {
    notFound();
  }
  if (!hasModule(user.workspace, "budget")) {
    return <ModuleDisabled moduleKey="budget" workspace={user.workspace} />;
  }

  const { id } = await params;
  const impact = await getBankDeletionImpact(user.workspace.id, id);
  if (!impact) notFound();
  const query = await searchParams;
  const statusLabel =
    BANK_CONNECTION_STATUSES.find((status) => status === impact.connection.status) ??
    impact.connection.status;

  return (
    <>
      <PageHeader
        title="Supprimer la connexion bancaire"
        description={impact.connection.bankName}
      />

      {query.status === "unconfirmed" ? (
        <Notice tone="warning">
          Cochez la case de confirmation pour supprimer définitivement la connexion.
        </Notice>
      ) : null}
      {query.status === "revoke_failed" ? (
        <Notice tone="error">
          La révocation auprès de finAPI a échoué : la connexion a été conservée. Réessayez
          ou révoquez-la depuis le tableau de bord finAPI avant de la supprimer ici.
        </Notice>
      ) : null}

      <Notice tone="warning">
        Suppression irréversible : la connexion est révoquée auprès de finAPI lorsqu&apos;elle
        est encore active, puis sa ligne, son identité et ses liens de comptes sont effacés.
        Les opérations déjà importées restent sur leurs comptes internes et les comptes
        internes eux-mêmes sont conservés.
      </Notice>

      <Card title="Impact de la suppression">
        <div className="flex flex-col gap-3 text-sm">
          <p>
            État : <Badge tone="neutral">{statusLabel}</Badge> · identité stockée :{" "}
            {impact.connection.hasIdentity ? "oui" : "non"}
            {impact.connection.lastSyncedAt
              ? ` · dernière synchronisation : ${formatInstant(impact.connection.lastSyncedAt)}`
              : ""}
          </p>
          <div>
            <h2 className="mb-1 font-medium">Sera supprimé</h2>
            <ul className="grid gap-1 sm:grid-cols-2">
              <li className="flex justify-between gap-2">
                <span>Connexion bancaire</span>
                <span className="tabular-nums">{impact.deleted.connection}</span>
              </li>
              <li className="flex justify-between gap-2">
                <span>Liens de comptes externes</span>
                <span className="tabular-nums">{impact.deleted.accountLinks}</span>
              </li>
              <li className="flex justify-between gap-2">
                <span>États d&apos;autorisation</span>
                <span className="tabular-nums">{impact.deleted.authorizationStates}</span>
              </li>
              <li className="flex justify-between gap-2">
                <span>Identités stockées</span>
                <span className="tabular-nums">{impact.deleted.identity}</span>
              </li>
            </ul>
          </div>
          <div>
            <h2 className="mb-1 font-medium">Sera conservé</h2>
            <ul className="grid gap-1 sm:grid-cols-2">
              <li className="flex justify-between gap-2">
                <span>Comptes internes liés</span>
                <span className="tabular-nums">{impact.kept.linkedAccounts}</span>
              </li>
              <li className="flex justify-between gap-2">
                <span>Opérations importées</span>
                <span className="tabular-nums">{impact.kept.importedTransactions}</span>
              </li>
            </ul>
          </div>
          {impact.willRevokeAtProvider ? (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Une révocation est effectuée auprès de finAPI avant la suppression.
            </p>
          ) : null}
        </div>
      </Card>

      <Card title="Confirmer la suppression">
        <form action={deleteBankConnectionAction} className="flex flex-wrap items-center gap-3">
          <input type="hidden" name="connectionId" value={impact.connection.id} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="confirm" value="yes" required />
            Je confirme la révocation et la suppression définitive de cette connexion bancaire.
          </label>
          <button
            type="submit"
            className="rounded-md border border-rose-300 px-3 py-1.5 text-sm text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950"
          >
            Supprimer définitivement
          </button>
          <Link href="/budget/bank" className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-700">
            Annuler
          </Link>
        </form>
      </Card>
    </>
  );
}
