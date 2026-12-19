import Link from "next/link";
import { Card, Notice, PageHeader } from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requirePermission } from "@/lib/auth/guard";
import { DEFAULT_TIME_ZONE, todayDateOnly } from "@/lib/dates";
import { hasModule } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import {
  DEFAULT_DISCOUNT_TEXT,
  DEFAULT_LATE_PENALTIES,
  emptyQuoteFormValues,
  nextQuoteNumber,
  toQuoteClientOption,
  type QuoteClientOption,
} from "@/modules/micro-business/quotes";
import { getSellerSetting, listClients, listPaymentAccounts } from "@/modules/micro-business/repository";
import {
  numberingOf,
  toPaymentAccountOption,
  toSellerSnapshot,
} from "@/modules/micro-business/seller-settings";
import { MicroBusinessTabs } from "../../micro-business-tabs";
import { QuoteEditor } from "../quote-editor";

export const dynamic = "force-dynamic";

/**
 * « Nouveau devis » — the editor with a blank document.
 *
 * The seller settings are required: a quote without an emitter is not a document. The
 * number is only a preview here; the server allocates it when the quote is created, so
 * two tabs cannot claim the same number.
 */
export default async function NewQuotePage() {
  const user = await requirePermission("read-financial");

  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const canManage = canManageBusinessRecords(user.workspace);
  const canExport = hasPermission(user.workspace, "export");

  if (!canManage) {
    return (
      <>
        <PageHeader title="Nouveau devis" />
        <MicroBusinessTabs current="/micro-business/estimates" />
        <Notice tone="info">
          Seuls le propriétaire et les administrateurs de l&apos;espace peuvent créer un
          devis.
        </Notice>
      </>
    );
  }

  const setting = await getSellerSetting(user.workspace.id);

  if (!setting) {
    return (
      <>
        <PageHeader title="Nouveau devis" />
        <MicroBusinessTabs current="/micro-business/estimates" />
        <Card
          title="Paramètres de l'émetteur requis"
          description="Le nom, l'adresse et les coordonnées de l'émetteur figurent sur chaque devis."
        >
          <Link href="/micro-business/settings" className="text-sm underline">
            Renseigner les paramètres de l&apos;émetteur
          </Link>
        </Card>
      </>
    );
  }

  const [clients, accounts] = await Promise.all([
    listClients(user.workspace.id),
    listPaymentAccounts(user.workspace.id),
  ]);
  const clientOptions: QuoteClientOption[] = clients
    .filter((client) => !client.archived)
    .map(toQuoteClientOption);
  const paymentAccounts = accounts.map(toPaymentAccountOption);

  const today = todayDateOnly(DEFAULT_TIME_ZONE);
  const numbering = numberingOf(setting);
  const nextNumber = nextQuoteNumber(
    numbering,
    today.getUTCFullYear(),
    today.getUTCMonth() + 1,
  );

  const initialValues = {
    ...emptyQuoteFormValues(today),
    number: nextNumber,
    specialMention: setting.defaultSpecialMention ?? "",
    latePenalties: setting.defaultLatePenalties ?? DEFAULT_LATE_PENALTIES,
    recoveryFee: setting.defaultRecoveryFee.toFixed(2),
    discountText: setting.defaultDiscountText ?? DEFAULT_DISCOUNT_TEXT,
    paymentMethod: setting.defaultPaymentMethod,
    paymentAccountId: setting.defaultPaymentAccountId ?? "",
  };

  return (
    <>
      <PageHeader
        title="Nouveau devis"
        description="La numérotation proposée vient des paramètres ; elle est allouée au moment de l'enregistrement. L'aperçu à droite suit la frappe."
        actions={
          <Link href="/micro-business/estimates" className="text-xs underline">
            ← Devis
          </Link>
        }
      />

      <MicroBusinessTabs current="/micro-business/estimates" />

      <QuoteEditor
        quoteId={null}
        initialValues={initialValues}
        initialClientId={null}
        seller={toSellerSnapshot(setting)}
        clients={clientOptions}
        paymentAccounts={paymentAccounts}
        storedClientSnapshot={null}
        nextNumber={nextNumber}
        numbering={numbering}
        canExport={canExport}
      />
    </>
  );
}
