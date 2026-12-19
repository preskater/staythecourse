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
import { requireUser } from "@/lib/auth/guard";
import { formatInstant } from "@/lib/dates";
import { readConnectorDiagnostics } from "@/modules/diagnostics/connector-run";
import type { ConnectorType } from "@/modules/diagnostics/connectors";
import { hasPermission } from "@/modules/identity/permissions";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import { DiagnosticsTabs } from "../diagnostics-tabs";
import { retryConnectorAction } from "./actions";

export const dynamic = "force-dynamic";

const buttonClass =
  "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800";

const STATUS_MESSAGES: Record<string, { tone: "info" | "warning" | "error"; text: string }> = {
  "retry-ok": { tone: "info", text: "Relance terminée." },
  "retry-failed": {
    tone: "error",
    text: "Relance terminée en échec : l'état ci-dessous reflète la dernière tentative.",
  },
  "retry-skipped": { tone: "warning", text: "Relance ignorée." },
  forbidden: {
    tone: "error",
    text: "Seuls les rôles autorisés peuvent relancer cette connexion.",
  },
  invalid: { tone: "error", text: "Demande de relance invalide." },
};

/** French explanation for the allowlisted skip codes the retry action may carry back. */
const SKIP_CODE_MESSAGES: Record<string, string> = {
  NO_TOKEN: "Aucun jeton lisible n'est enregistré : reconnectez la connexion.",
  NOT_FOUND: "Connexion introuvable dans cet espace.",
  REVOKED: "La clé a été révoquée : remplacez-la pour pouvoir relancer.",
  REAUTH_REQUIRED: "La banque demande une réautorisation avant toute synchronisation.",
  DAILY_LIMIT: "La limite de quatre actualisations bancaires par jour est atteinte.",
  REFRESH_COOLDOWN:
    "Patientez une minute avant de relancer une synchronisation bancaire manuelle.",
  SKIPPED_RUNNING: "Une synchronisation bancaire est déjà en cours pour cette connexion.",
  NO_MAPPING: "Aucun compte bancaire n'est lié : la synchronisation n'a rien à importer.",
  NOT_CONFIGURED: "La connexion bancaire n'est pas configurée sur ce serveur.",
  IDENTITY_UNREADABLE: "L'identité finAPI est illisible : reconnectez la banque.",
  NOT_CONNECTED: "Cette connexion n'est pas active.",
  MODULE_DISABLED: "Le module de cette connexion est désactivé dans cet espace : relance ignorée.",
  NOT_ENTITLED: "Le module de cette connexion n'est pas inclus dans l'offre de cet espace : relance ignorée.",
  SKIPPED: "Relance ignorée.",
};

function resolveNotice(
  status: string | null,
  code: string | null,
): { tone: "info" | "warning" | "error"; text: string } | null {
  if (!status || !STATUS_MESSAGES[status]) return null;
  const base = STATUS_MESSAGES[status];
  if (status === "retry-skipped") {
    return { tone: base.tone, text: (code ? SKIP_CODE_MESSAGES[code] : undefined) ?? base.text };
  }
  return base;
}

/**
 * « Diagnostic — Connecteurs » (M19-03).
 *
 * Per connector: safe permissions, quota, rate limit, stored read position, freshness,
 * safe error and two gestures — a retry that reuses the existing bounded flow, and a
 * link to the existing setup page for reconnection (where credential changes are
 * audited). Nothing here reads a credential column or contacts a provider on render.
 */
export default async function ConnectorDiagnosticsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  const params = await searchParams;
  const report = await readConnectorDiagnostics(user.workspace);
  const notice = resolveNotice(
    typeof params.status === "string" ? params.status : null,
    typeof params.code === "string" ? params.code : null,
  );

  const canWrite = hasPermission(user.workspace.role, "write");
  const canManageBusiness = canManageBusinessRecords(user.workspace.role);
  const canRetryFamily = (family: ConnectorType): boolean => {
    if (family === "AI_PROVIDER") return canWrite && canManageBusiness;
    return canWrite;
  };

  return (
    <>
      <PageHeader
        title="Diagnostic"
        description={`État des connecteurs au ${formatInstant(new Date(report.generatedAt))}. Aucun jeton, aucune clé ni réponse brute n'est lu ou affiché. Une relance réutilise le flux borné existant et est journalisée ; « Reconnecter » ouvre la page de configuration où le secret est remplacé et audité.`}
      />

      <DiagnosticsTabs current="connectors" />

      {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}

      {report.families.length === 0 ? (
        <EmptyState
          title="Aucun module connecteur actif"
          description="Activez Développement, Coûts IA ou Budget pour voir l'état de ses connecteurs."
        />
      ) : (
        report.families.map((family) => (
          <Card
            key={family.family}
            title={family.title}
            description={family.description}
            actions={
              <Link href={family.setupHref} className={buttonClass}>
                {family.setupLabel}
              </Link>
            }
          >
            {family.notice ? <Notice tone="warning">{family.notice}</Notice> : null}

            {family.connectors.length === 0 ? (
              <EmptyState title={family.emptyTitle} description={family.emptyDescription} />
            ) : (
              <TableShell caption={`Connecteurs — ${family.title}`}>
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>Connecteur</th>
                    <th scope="col" className={thClass}>État</th>
                    <th scope="col" className={thClass}>Permissions</th>
                    <th scope="col" className={thClass}>Quota et limite</th>
                    <th scope="col" className={thClass}>Position de lecture</th>
                    <th scope="col" className={thClass}>Fraîcheur</th>
                    <th scope="col" className={thClass}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {family.connectors.map((connector) => (
                    <tr key={`${connector.connectorType}-${connector.id}`}>
                      <td className={tdClass}>
                        <span className="font-medium">{connector.name}</span>
                        {connector.detail ? (
                          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                            {connector.detail}
                          </span>
                        ) : null}
                      </td>
                      <td className={tdClass}>
                        <Badge tone={connector.stateTone}>{connector.stateLabel}</Badge>
                        {connector.error ? (
                          <span className="mt-1 block text-xs">{connector.error}</span>
                        ) : null}
                      </td>
                      <td className={tdClass}>{connector.permissions}</td>
                      <td className={tdClass}>
                        <span className="block">{connector.quota}</span>
                        <span className="mt-1 block text-xs text-zinc-600 dark:text-zinc-400">
                          {connector.rateLimit}
                        </span>
                      </td>
                      <td className={tdClass}>{connector.position}</td>
                      <td className={tdClass}>{connector.freshness}</td>
                      <td className={tdClass}>
                        <div className="flex flex-col items-start gap-2">
                          {canRetryFamily(family.family) && connector.retryable ? (
                            <form action={retryConnectorAction}>
                              <input
                                type="hidden"
                                name="connectorType"
                                value={connector.connectorType}
                              />
                              <input type="hidden" name="connectionId" value={connector.id} />
                              <button type="submit" className={buttonClass}>
                                {connector.retryLabel}
                              </button>
                            </form>
                          ) : null}
                          <Link href={connector.reconnectHref} className={buttonClass}>
                            {connector.reconnectLabel}
                          </Link>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>
        ))
      )}
    </>
  );
}
