import Link from "next/link";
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
import { ModuleDisabled } from "@/components/module-disabled";
import { requirePermission } from "@/lib/auth/guard";
import { DEFAULT_TIME_ZONE, todayDateOnly } from "@/lib/dates";
import { readSearchParam, type SearchParamsInput } from "@/lib/search-params";
import { hasModule } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import {
  getSellerSetting,
  listPaymentAccounts,
} from "@/modules/micro-business/repository";
import {
  toPaymentAccountOption,
  toSellerSettingFormValues,
} from "@/modules/micro-business/seller-settings";
import { MicroBusinessTabs } from "../micro-business-tabs";
import { DeletePaymentAccountButton } from "./payment-account-delete";
import { PaymentAccountForm } from "./payment-account-form";
import { QuoteDataTransfer } from "./quote-data-transfer";
import { SellerSettingsForm } from "./seller-settings-form";

export const dynamic = "force-dynamic";

/**
 * « Paramètres » — the emitter printed on quotes, the payment defaults, the numbering
 * and the default legal texts. Existing quotes keep their own snapshot, so changing
 * these values never rewrites a document already issued.
 *
 * The payment accounts are a small list of their own: many accounts can be registered,
 * one is proposed by default, and a quote selects one with a snapshot.
 */
export default async function MicroBusinessSettingsPage({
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
  const [setting, accounts] = await Promise.all([
    getSellerSetting(user.workspace.id),
    listPaymentAccounts(user.workspace.id),
  ]);
  const today = todayDateOnly(DEFAULT_TIME_ZONE);
  const accountOptions = accounts.map(toPaymentAccountOption);

  // An unknown or foreign identifier falls back to the creation form without
  // revealing anything: the list is already workspace-scoped.
  const editAccountId = canManage ? readSearchParam(params, "editAccount") : undefined;
  const editingAccount = editAccountId
    ? (accounts.find((account) => account.id === editAccountId) ?? null)
    : null;

  return (
    <>
      <PageHeader
        title="Paramètres"
        description="L'émetteur, les comptes bancaires, la numérotation et les mentions par défaut des devis. Chaque devis conserve les valeurs de son émission : modifier ces réglages ne change pas un devis déjà créé."
      />

      <MicroBusinessTabs current="/micro-business/settings" />

      {canManage ? (
        <>
          <Card title="Émetteur et numérotation">
            <SellerSettingsForm
              initialValues={toSellerSettingFormValues(setting, today.getUTCFullYear())}
              year={today.getUTCFullYear()}
              month={today.getUTCMonth() + 1}
              paymentAccounts={accountOptions}
            />
          </Card>

          <Card
            id="payment-accounts"
            title={
              editingAccount
                ? `Modifier le compte « ${editingAccount.label} »`
                : "Comptes bancaires"
            }
            description="Un devis imprime le compte sélectionné ; plusieurs comptes peuvent coexister et le compte par défaut est proposé aux nouveaux devis."
            actions={
              editingAccount ? (
                <Link href="/micro-business/settings#payment-accounts" className="text-xs underline">
                  Annuler la modification
                </Link>
              ) : null
            }
          >
            <div className="flex flex-col gap-4">
              <PaymentAccountForm key={editingAccount?.id ?? "new"} account={editingAccount} />

              {accounts.length === 0 ? (
                <EmptyState
                  title="Aucun compte bancaire"
                  description="Ajoutez un compte pour imprimer un RIB sur les devis."
                />
              ) : (
                <TableShell caption="Comptes bancaires de l'émetteur">
                  <thead>
                    <tr>
                      <th scope="col" className={thClass}>
                        Compte
                      </th>
                      <th scope="col" className={thClass}>
                        Banque
                      </th>
                      <th scope="col" className={thClass}>
                        IBAN
                      </th>
                      <th scope="col" className={thClass}>
                        BIC
                      </th>
                      <th scope="col" className={thClass}>
                        État
                      </th>
                      <th scope="col" className={thClass}>
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {accounts.map((account) => (
                      <tr key={account.id}>
                        <td className={tdClass}>{account.label}</td>
                        <td className={tdClass}>{account.bankName ?? "—"}</td>
                        <td className={tdClass}>{account.iban ?? "—"}</td>
                        <td className={tdClass}>{account.bic ?? "—"}</td>
                        <td className={tdClass}>
                          <Badge
                            tone={
                              setting?.defaultPaymentAccountId === account.id
                                ? "positive"
                                : "neutral"
                            }
                          >
                            {setting?.defaultPaymentAccountId === account.id
                              ? "Par défaut"
                              : "Secondaire"}
                          </Badge>
                        </td>
                        <td className={tdClass}>
                          <span className="flex flex-wrap items-start gap-2">
                            <Link
                              href={`/micro-business/settings?editAccount=${account.id}#payment-accounts`}
                              className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                            >
                              Modifier
                            </Link>
                            <DeletePaymentAccountButton
                              accountId={account.id}
                              label={account.label}
                            />
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </TableShell>
              )}
            </div>
          </Card>
        </>
      ) : (
        <Notice tone="info">
          Seuls le propriétaire et les administrateurs de l&apos;espace peuvent modifier
          ces paramètres.
        </Notice>
      )}

      <Card
        title="Sauvegarde des devis"
        description="Un fichier JSON contient l'émetteur, les clients, les devis et leurs lignes. Il ne contient aucun secret d'authentification."
      >
        <QuoteDataTransfer canExport={canExport} canManage={canManage} />
      </Card>
    </>
  );
}
