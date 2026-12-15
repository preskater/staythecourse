import Link from "next/link";
import {
  Badge,
  EmptyState,
  Notice,
  PageHeader,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requirePermission } from "@/lib/auth/guard";
import { formatDateOnly } from "@/lib/dates";
import {
  formatCents,
  QUOTE_STATUSES,
  QUOTE_STATUS_LABELS,
  quoteTotalTTCCents,
} from "@/modules/micro-business/quotes";
import { readSearchParam, type SearchParamsInput } from "@/lib/search-params";
import { hasModule } from "@/modules/catalog/catalog";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import { hasPermission } from "@/modules/identity/permissions";
import { listQuotes } from "@/modules/micro-business/repository";
import { MicroBusinessTabs } from "../micro-business-tabs";
import { QuoteRowActions } from "./quote-row-actions";

export const dynamic = "force-dynamic";

type StatusTone = "neutral" | "positive" | "negative" | "warning";

function statusTone(status: string): StatusTone {
  switch (status) {
    case "ACCEPTE":
      return "positive";
    case "REFUSE":
      return "negative";
    case "BROUILLON":
    case "ENVOYE":
      return "warning";
    default:
      return "neutral";
  }
}

/**
 * « Devis » — every quote of the workspace.
 *
 * The list reads all quotes and filters in memory: a personal workspace holds a few
 * hundred at most, and the snapshot client name is already part of the row. A member
 * reads; only the owner and admins see the write actions. The PDF follows the export
 * permission, like every other file the dashboard hands out.
 */
export default async function QuotesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParamsInput>;
}) {
  const user = await requirePermission("read-financial");

  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const params = await searchParams;
  const canManage = canManageBusinessRecords(user.workspace);
  const canExport = hasPermission(user.workspace, "export");
  const quotes = await listQuotes(user.workspace.id);

  const query = (readSearchParam(params, "q") ?? "").trim().toLocaleLowerCase("fr");
  const statusParam = readSearchParam(params, "status");
  const status = QUOTE_STATUSES.find((value) => value === statusParam) ?? null;

  const filtered = quotes.filter((quote) => {
    if (status && quote.status !== status) {
      return false;
    }
    if (query.length === 0) {
      return true;
    }

    return (
      quote.number.toLocaleLowerCase("fr").includes(query) ||
      quote.clientSnapshot.name.toLocaleLowerCase("fr").includes(query)
    );
  });

  return (
    <>
      <PageHeader
        title="Devis"
        description="Devis, révisions et conditions. Un devis se modifie librement tant qu'il n'est pas accepté ; le numéro est unique dans l'espace et les montants sont calculés à partir des lignes."
        actions={
          canManage ? (
            <Link
              href="/micro-business/estimates/new"
              className="whitespace-nowrap rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
            >
              Nouveau devis
            </Link>
          ) : null
        }
      />

      <MicroBusinessTabs current="/micro-business/estimates" />

      {canManage ? null : (
        <Notice tone="info">
          Seuls le propriétaire et les administrateurs de l&apos;espace peuvent créer ou
          modifier un devis. Vous pouvez consulter les devis existants.
        </Notice>
      )}

      <form method="get" action="/micro-business/estimates" className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Rechercher</span>
          <input
            type="search"
            name="q"
            defaultValue={readSearchParam(params, "q") ?? ""}
            placeholder="Numéro ou client"
            className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Statut</span>
          <select
            name="status"
            defaultValue={status ?? ""}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          >
            <option value="">Tous</option>
            {QUOTE_STATUSES.map((value) => (
              <option key={value} value={value}>
                {QUOTE_STATUS_LABELS[value]}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
        >
          Filtrer
        </button>
        {query.length > 0 || status ? (
          <Link href="/micro-business/estimates" className="text-xs underline">
            Réinitialiser
          </Link>
        ) : null}
      </form>

      {quotes.length === 0 ? (
        <EmptyState
          title="Aucun devis"
          description="Créez un devis pour y ajouter des lignes, calculer la TVA et générer le PDF."
          action={
            canManage ? (
              <Link href="/micro-business/estimates/new" className="text-sm underline">
                Créer le premier devis
              </Link>
            ) : undefined
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          title="Aucun devis ne correspond"
          description="Modifiez la recherche ou le statut, ou réinitialisez les filtres."
        />
      ) : (
        <TableShell caption="Devis de l'espace">
          <thead>
            <tr>
              <th scope="col" className={thClass}>
                Numéro
              </th>
              <th scope="col" className={thClass}>
                Client
              </th>
              <th scope="col" className={thClass}>
                Émission
              </th>
              <th scope="col" className={thClass}>
                Total TTC
              </th>
              <th scope="col" className={thClass}>
                Statut
              </th>
              <th scope="col" className={thClass}>
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((quote) => (
              <tr key={quote.id}>
                <td className={tdClass}>
                  <Link
                    href={`/micro-business/estimates/${quote.id}`}
                    className="font-medium underline-offset-2 hover:underline"
                  >
                    {quote.number}
                  </Link>
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                    {quote.sellerSnapshot.name}
                  </span>
                </td>
                <td className={tdClass}>{quote.clientSnapshot.name}</td>
                <td className={tdClass}>{formatDateOnly(quote.issueDate)}</td>
                <td className={tdClass}>
                  {formatCents(quoteTotalTTCCents(quote))}
                </td>
                <td className={tdClass}>
                  <Badge tone={statusTone(quote.status)}>
                    {QUOTE_STATUS_LABELS[quote.status]}
                  </Badge>
                </td>
                <td className={tdClass}>
                  <QuoteRowActions
                    quoteId={quote.id}
                    number={quote.number}
                    canManage={canManage}
                    canExport={canExport}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </TableShell>
      )}
    </>
  );
}
