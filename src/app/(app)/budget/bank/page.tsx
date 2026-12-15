import Link from "next/link";
import { notFound } from "next/navigation";
import { ModuleDisabled } from "@/components/module-disabled";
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
import { hasPermission } from "@/modules/identity/permissions";
import { formatInstant } from "@/lib/dates";
import { readSearchParam, type SearchParamsInput } from "@/lib/search-params";
import { hasModule } from "@/modules/catalog/catalog";
import { viewerOf } from "@/modules/identity/scope";
import { listAccountsForManagement } from "@/modules/budget/repository";
import { getFinApiConfig } from "@/modules/bank/config";
import {
  BANK_CONNECTION_DISPLAY_LABELS,
  bankConnectionDisplayState,
  isBankOwnerAllowed,
  type BankConnectionDisplayState,
} from "@/modules/bank/domain";
import {
  listExternalAccountsForConnection,
  type ExternalAccountsResult,
} from "@/modules/bank/connection-service";
import { listBankConnectionsWithLinks } from "@/modules/bank/repository";
import {
  disconnectBankConnectionAction,
  reauthorizeBankConnectionAction,
  syncBankConnectionAction,
} from "../bank-actions";
import { BankAccountMapping } from "./bank-account-mapping";
import { BankConnect } from "./bank-connect";
import { BankUnlinkButton } from "./bank-unlink-button";

export const dynamic = "force-dynamic";

const BANK_NOTICES: Record<
  string,
  { tone: "info" | "warning" | "error"; text: string }
> = {
  connected: {
    tone: "info",
    text: "Connexion bancaire finalisée. Les comptes exposés par la banque peuvent être liés ci-dessous.",
  },
  error: {
    tone: "error",
    text: "L'opération bancaire a échoué. Consultez la dernière erreur de la connexion concernée.",
  },
  invalid: {
    tone: "warning",
    text: "Lien d'autorisation invalide, expiré ou déjà utilisé. Recommencez la connexion.",
  },
  disconnected: {
    tone: "info",
    text: "Connexion bancaire déconnectée. Les opérations déjà importées restent enregistrées.",
  },
  deleted: {
    tone: "info",
    text: "Connexion bancaire supprimée : identité et liens effacés, opérations déjà importées conservées sur leurs comptes internes.",
  },
  not_found: {
    tone: "warning",
    text: "Connexion bancaire introuvable dans cet espace.",
  },
  pending: {
    tone: "warning",
    text: "Autorisation en cours : le formulaire bancaire n'est pas encore finalisé.",
  },
  reauth_required: {
    tone: "warning",
    text: "Réautorisation requise : la banque demande un nouveau consentement.",
  },
  sync_error: {
    tone: "error",
    text: "La synchronisation a échoué. Consultez la dernière erreur de la connexion.",
  },
  sync_ok: {
    tone: "info",
    text: "Synchronisation terminée. Les compteurs de la dernière exécution sont affichés sur la connexion.",
  },
  sync_partial: {
    tone: "warning",
    text: "Synchronisation partielle : certaines opérations n'ont pas pu être lues. Consultez la dernière erreur.",
  },
  sync_running: {
    tone: "warning",
    text: "Une synchronisation est déjà en cours pour cette connexion.",
  },
  sync_refresh_cooldown: {
    tone: "warning",
    text: "Patientez une minute avant de relancer une synchronisation manuelle.",
  },
  sync_daily_limit: {
    tone: "warning",
    text: "La limite de quatre synchronisations bancaires par jour est atteinte.",
  },
  sync_reauth_required: {
    tone: "warning",
    text: "Cette connexion doit être réautorisée avant de pouvoir se synchroniser.",
  },
  sync_no_mapping: {
    tone: "warning",
    text: "Aucun compte bancaire n'est lié : la synchronisation n'a rien à importer.",
  },
  sync_not_connected: {
    tone: "warning",
    text: "Cette connexion bancaire n'est pas active.",
  },
  sync_not_found: {
    tone: "warning",
    text: "Connexion bancaire introuvable.",
  },
  sync_not_configured: {
    tone: "warning",
    text: "La connexion bancaire n'est pas configurée sur ce serveur.",
  },
  sync_identity_unreadable: {
    tone: "warning",
    text: "L'identité finAPI de cette connexion est illisible : reconnectez la banque.",
  },
  sync_invalid: {
    tone: "warning",
    text: "Demande de synchronisation invalide.",
  },
};

const secondaryButtonClass =
  "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800";

function stateTone(
  state: BankConnectionDisplayState,
): "neutral" | "positive" | "warning" | "negative" {
  switch (state) {
    case "SYNCED":
    case "CONNECTED_NEVER_SYNCED":
      return "positive";
    case "PENDING":
    case "REAUTH_REQUIRED":
      return "warning";
    case "SYNC_ERROR":
      return "negative";
    default:
      return "neutral";
  }
}

function canReauthorize(state: BankConnectionDisplayState): boolean {
  return state === "REAUTH_REQUIRED" || state === "SYNC_ERROR";
}

export default async function BankPage({
  searchParams,
}: {
  searchParams: Promise<SearchParamsInput>;
}) {
  const user = await requirePermission("read-financial");
  // A personal workspace is owner-only for bank data; company/family keep the
  // workspace permission. Server-side, not a hidden button.
  if (!isBankOwnerAllowed(user.workspace)) {
    notFound();
  }
  // A direct link explains the state instead of a 404, and reads nothing of the module.
  if (!hasModule(user.workspace, "budget")) {
    return <ModuleDisabled moduleKey="budget" workspace={user.workspace} />;
  }

  const params = await searchParams;
  const notice = BANK_NOTICES[readSearchParam(params, "bank") ?? ""];
  const canManageCredentials = hasPermission(user.workspace, "manage-credentials");

  let configured = true;
  try {
    configured = getFinApiConfig() !== null;
  } catch {
    // A partial or invalid configuration is shown as "not configured"; no value leaks.
    configured = false;
  }

  const [connections, managedAccounts] = await Promise.all([
    listBankConnectionsWithLinks(user.workspace.id),
    listAccountsForManagement(viewerOf(user)),
  ]);

  const activeAccounts = managedAccounts
    .filter((account) => account.archivedAt === null)
    .map((account) => ({
      id: account.id,
      name: account.name,
      currency: account.currency,
    }));

  const externalAccounts = new Map<string, ExternalAccountsResult>();
  if (configured) {
    await Promise.all(
      connections
        .filter(
          (connection) =>
            connection.status === "CONNECTED" &&
            connection.externalConnectionId !== null,
        )
        .map(async (connection) => {
          externalAccounts.set(
            connection.id,
            await listExternalAccountsForConnection({
              workspaceId: user.workspace.id,
              connectionId: connection.id,
            }),
          );
        }),
    );
  }

  return (
    <>
      <PageHeader
        title="Connexion bancaire"
        description="Connexion en lecture seule à vos comptes bancaires, par formulaire hébergé finAPI. Vos identifiants bancaires ne passent jamais par cette application, et aucune opération n'est envoyée à la banque."
        actions={
          <Link href="/budget?tab=accounts" className={secondaryButtonClass}>
            Retour aux comptes
          </Link>
        }
      />

      {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}

      {!configured ? (
        <Notice tone="warning">
          <strong>Connexion bancaire non configurée.</strong> Le serveur n&apos;a pas de
          connexion finAPI active. Aucun réglage d&apos;environnement n&apos;est affiché
          ici ; demandez à l&apos;opérateur de configurer le service.
        </Notice>
      ) : (
        <>
          <Card
            title="Connecter une banque"
            description="Recherchez votre banque, puis autorisez la lecture de vos comptes sur le formulaire hébergé par finAPI. Aucun mot de passe bancaire n'est saisi dans cette application."
          >
            <BankConnect />
          </Card>

          {connections.length === 0 ? (
            <EmptyState
              title="Non connectée"
              description="Aucune banque n'est encore connectée à cet espace. Utilisez la recherche ci-dessus pour commencer."
            />
          ) : (
            connections.map((connection) => {
              const state = bankConnectionDisplayState({
                configured: true,
                status: connection.status,
                lastSyncedAt: connection.lastSyncedAt,
              });
              const label = BANK_CONNECTION_DISPLAY_LABELS[state];
              const external = externalAccounts.get(connection.id);
              const unmapped =
                external?.status === "ok"
                  ? external.accounts.filter(
                      (account) =>
                        !connection.links.some(
                          (link) => link.externalAccountId === account.externalId,
                        ),
                    )
                  : [];

              return (
                <Card
                  key={connection.id}
                  title={connection.bankName}
                  description="Connexion bancaire en lecture seule. Aucune opération n'est écrite vers la banque."
                  actions={<Badge tone={stateTone(state)}>{label}</Badge>}
                >
                  <div className="flex flex-col gap-4">
                    <dl className="grid gap-3 text-sm sm:grid-cols-3">
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Dernière synchronisation réussie
                        </dt>
                        <dd>
                          {connection.lastSyncedAt
                            ? formatInstant(connection.lastSyncedAt)
                            : "Jamais synchronisée"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Dernière erreur
                        </dt>
                        <dd>
                          {connection.lastSyncError ? (
                            <code className="text-xs">{connection.lastSyncError}</code>
                          ) : (
                            "—"
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-zinc-500 dark:text-zinc-400">
                          Comptes liés
                        </dt>
                        <dd>{connection.links.length}</dd>
                      </div>
                    </dl>

                    {connection.lastRunCounters ? (
                      <p className="text-xs text-zinc-600 dark:text-zinc-400">
                        Dernière exécution : {connection.lastRunCounters.fetched}{" "}
                        récupérée(s), {connection.lastRunCounters.created} créée(s),{" "}
                        {connection.lastRunCounters.skippedDuplicates} doublon(s),{" "}
                        {connection.lastRunCounters.skippedPending} en attente,{" "}
                        {connection.lastRunCounters.skippedIgnored} supprimée(s)
                        localement, {connection.lastRunCounters.rejected} rejetée(s),{" "}
                        {connection.lastRunCounters.failed} échec(s),{" "}
                        {connection.lastRunCounters.changed} modifiée(s) à la banque.
                        {connection.lastRunCounters.duplicateScanTruncated
                          ? " La vérification des doublons a atteint sa limite : des doublons manuels peuvent subsister."
                          : ""}
                      </p>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-2">
                      {canReauthorize(state) ? (
                        <form action={reauthorizeBankConnectionAction}>
                          <input
                            type="hidden"
                            name="connectionId"
                            value={connection.id}
                          />
                          <button type="submit" className={secondaryButtonClass}>
                            Réautoriser
                          </button>
                        </form>
                      ) : null}

                      {state === "CONNECTED_NEVER_SYNCED" || state === "SYNCED" ? (
                        <form action={syncBankConnectionAction}>
                          <input
                            type="hidden"
                            name="connectionId"
                            value={connection.id}
                          />
                          <button type="submit" className={secondaryButtonClass}>
                            Synchroniser
                          </button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          disabled
                          className={secondaryButtonClass}
                          title="Réautorisez ou reconnectez la banque avant de synchroniser."
                        >
                          Synchroniser
                        </button>
                      )}

                      {state !== "DISCONNECTED" ? (
                        <form action={disconnectBankConnectionAction}>
                          <input
                            type="hidden"
                            name="connectionId"
                            value={connection.id}
                          />
                          <button type="submit" className={secondaryButtonClass}>
                            Déconnecter
                          </button>
                        </form>
                      ) : null}
                      {canManageCredentials ? (
                        <Link
                          href={`/budget/bank/${connection.id}/delete`}
                          className="rounded-md border border-rose-300 px-3 py-1.5 text-sm text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950"
                        >
                          Supprimer la connexion
                        </Link>
                      ) : null}
                    </div>

                    {state === "PENDING" ? (
                      <Notice tone="warning">
                        Autorisation en cours. Terminez le formulaire bancaire, ou
                        déconnectez pour recommencer.
                      </Notice>
                    ) : null}

                    {state === "REAUTH_REQUIRED" ? (
                      <Notice tone="warning">
                        Le consentement bancaire a expiré ou la banque demande une
                        nouvelle authentification. Utilisez « Réautoriser ».
                      </Notice>
                    ) : null}

                    {state === "SYNC_ERROR" ? (
                      <Notice tone="error">
                        La connexion est en erreur. Réautorisez-la ou reconnectez la
                        banque.
                      </Notice>
                    ) : null}

                    {connection.status === "CONNECTED" ? (
                      <div className="flex flex-col gap-3">
                        {external?.status === "error" ? (
                          <Notice tone="warning">
                            Les comptes bancaires n&apos;ont pas pu être relus (
                            <code>{external.code}</code>). Les comptes déjà liés
                            restent utilisables.
                          </Notice>
                        ) : null}

                        {external?.status === "ok" && external.truncated ? (
                          <Notice tone="warning">
                            La liste des comptes bancaires est partielle : la limite de
                            pages a été atteinte.
                          </Notice>
                        ) : null}

                        {external?.status === "ok" && external.accounts.length === 0 ? (
                          <Notice tone="info">
                            La banque n&apos;a exposé aucun compte pour cette connexion.
                          </Notice>
                        ) : null}

                        {connection.links.length > 0 ? (
                          <TableShell caption="Comptes bancaires liés">
                            <thead>
                              <tr>
                                <th scope="col" className={thClass}>
                                  Compte bancaire
                                </th>
                                <th scope="col" className={thClass}>
                                  Devise
                                </th>
                                <th scope="col" className={thClass}>
                                  Compte interne
                                </th>
                                <th scope="col" className={thClass}>
                                  Action
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {connection.links.map((link) => (
                                <tr key={link.id}>
                                  <td className={tdClass}>{link.maskedIban}</td>
                                  <td className={tdClass}>{link.currency}</td>
                                  <td className={tdClass}>
                                    {link.accountName}{" "}
                                    {link.accountArchived ? (
                                      <Badge tone="warning">Compte archivé</Badge>
                                    ) : null}
                                  </td>
                                  <td className={tdClass}>
                                    <BankUnlinkButton linkId={link.id} />
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </TableShell>
                        ) : (
                          <Notice tone="info">
                            Aucun compte bancaire n&apos;est encore lié. Liez un compte
                            ci-dessous pour préparer l&apos;import (M20-04).
                          </Notice>
                        )}

                        {unmapped.length > 0 ? (
                          <div className="flex flex-col gap-3">
                            <h3 className="text-sm font-semibold">
                              Comptes bancaires à lier
                            </h3>
                            {unmapped.map((account) => (
                              <BankAccountMapping
                                key={account.externalId}
                                connectionId={connection.id}
                                externalAccountId={account.externalId}
                                maskedIban={account.maskedIban}
                                currency={account.currency}
                                suggestedType={account.suggestedType}
                                accounts={activeAccounts}
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </Card>
              );
            })
          )}
        </>
      )}
    </>
  );
}
