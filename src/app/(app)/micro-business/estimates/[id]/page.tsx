import Link from "next/link";
import { notFound } from "next/navigation";
import { Notice, PageHeader } from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requirePermission } from "@/lib/auth/guard";
import { hasModule } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import {
  toQuoteClientOption,
  toQuoteDocumentData,
  toQuoteFormValues,
  type QuoteClientOption,
  type QuoteNumbering,
} from "@/modules/micro-business/quotes";
import { findQuote, getSellerSetting, listClients, listPaymentAccounts } from "@/modules/micro-business/repository";
import { numberingOf, toPaymentAccountOption } from "@/modules/micro-business/seller-settings";
import { MicroBusinessTabs } from "../../micro-business-tabs";
import { QuoteEditor } from "../quote-editor";
import { QuotePreview } from "../quote-preview";

export const dynamic = "force-dynamic";

const FALLBACK_NUMBERING: QuoteNumbering = {
  prefix: "D",
  pattern: "{PREFIX}-{YYYY}-{SEQ:4}",
  counter: 0,
  counterYear: null,
  resetYearly: true,
};

/**
 * One quote: the editor for a manager, the issued document for anyone else.
 *
 * The lookup is workspace-scoped; a foreign identifier is a 404, never a hint that the
 * row exists elsewhere. The stored seller and client snapshots are what the read-only
 * view prints: later settings edits do not rewrite a sent quote.
 */
export default async function QuotePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePermission("read-financial");

  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const { id } = await params;
  const quote = await findQuote(user.workspace.id, id);
  if (!quote) {
    notFound();
  }

  const canManage = canManageBusinessRecords(user.workspace);
  const canExport = hasPermission(user.workspace, "export");

  if (!canManage) {
    return (
      <>
        <PageHeader
          title={`Devis ${quote.number}`}
          description={`Émis pour ${quote.clientSnapshot.name}. Cette version est en lecture seule pour votre rôle.`}
          actions={
            <span className="flex flex-wrap gap-2">
              {canExport ? (
                <a href={`/api/quotes/${quote.id}/pdf`} className="text-xs underline">
                  Télécharger le PDF
                </a>
              ) : null}
              <Link href="/micro-business/estimates" className="text-xs underline">
                ← Devis
              </Link>
            </span>
          }
        />
        <MicroBusinessTabs current="/micro-business/estimates" />
        <Notice tone="info">
          Seuls le propriétaire et les administrateurs de l&apos;espace peuvent modifier
          ce devis.
        </Notice>
        <QuotePreview data={toQuoteDocumentData(quote)} />
      </>
    );
  }

  const [setting, clients, accounts] = await Promise.all([
    getSellerSetting(user.workspace.id),
    listClients(user.workspace.id),
    listPaymentAccounts(user.workspace.id),
  ]);

  // The archived client of the current quote stays selectable: editing must not force
  // a different client on an existing document.
  const clientOptions: QuoteClientOption[] = clients
    .filter((client) => !client.archived || client.id === quote.clientId)
    .map(toQuoteClientOption);
  const paymentAccounts = accounts.map(toPaymentAccountOption);
  // A quote issued before payment accounts existed has no live account id; the
  // seller's default account is proposed so the editor prints bank details.
  const initialValues = {
    ...toQuoteFormValues(quote),
    paymentAccountId: quote.paymentAccountId ?? setting?.defaultPaymentAccountId ?? "",
  };

  return (
    <>
      <PageHeader
        title={`Devis ${quote.number}`}
        description={`Émis pour ${quote.clientSnapshot.name}. Le numéro est unique dans l'espace ; l'aperçu suit la frappe.`}
        actions={
          <Link href="/micro-business/estimates" className="text-xs underline">
            ← Devis
          </Link>
        }
      />

      <MicroBusinessTabs current="/micro-business/estimates" />

      <QuoteEditor
        quoteId={quote.id}
        initialValues={initialValues}
        initialClientId={quote.clientId}
        seller={quote.sellerSnapshot}
        clients={clientOptions}
        paymentAccounts={paymentAccounts}
        storedClientSnapshot={quote.clientSnapshot}
        nextNumber={quote.number}
        numbering={setting ? numberingOf(setting) : FALLBACK_NUMBERING}
        canExport={canExport}
      />
    </>
  );
}
