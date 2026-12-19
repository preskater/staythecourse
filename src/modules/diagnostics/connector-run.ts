import { getPrisma } from "@/lib/db";
import { ADAPTERS, AI_PROVIDER_LABELS } from "@/modules/ai-costs/connections";
import { listAiConnections } from "@/modules/ai-costs/connections.repository";
import { getFinApiConfig } from "@/modules/bank/config";
import { isBankOwnerAllowed, type BankConnectionStatus } from "@/modules/bank/domain";
import type { ModuleKey } from "@/modules/catalog/catalog";
import {
  CONNECTOR_FAMILY_META,
  describeAiConnection,
  describeBankConnection,
  describeIntegration,
  type AiObservation,
  type BankConnectionObservation,
  type BankObservation,
  type ConnectorFamilyDiagnostic,
  type ConnectorType,
  type IntegrationObservation,
  type IntegrationQuotaObservation,
} from "./connectors";
import { describeInstance, type SyncRunStatus } from "@/modules/integrations/domain";
import { createGitHubAdapter } from "@/modules/integrations/github";
import { createGitLabAdapter } from "@/modules/integrations/gitlab";
import { listConnections } from "@/modules/integrations/repository";

/**
 * Reads the connector diagnostics of one workspace (M19-03).
 *
 * - Disabled modules are not queried at all, and the bank family is skipped unless
 *   `isBankOwnerAllowed` holds (personal workspace: owner only, like the bank page).
 * - Every query is workspace-scoped; no probe returns a credential and its own
 *   queries select no ciphertext, identity or IBAN column (the existing safe listers
 *   only expose whether a token is stored). No probe contacts a provider.
 * - A probe failure becomes a notice on its family instead of hiding the others;
 *   only the error name is logged.
 */

export type ConnectorWorkspace = {
  id: string;
  kind: string;
  role: string;
  modules: readonly ModuleKey[];
};

export type ConnectorProbes = {
  integrations: (workspaceId: string) => Promise<IntegrationObservation[]>;
  aiProviders: (workspaceId: string) => Promise<AiObservation[]>;
  bank: (workspaceId: string) => Promise<BankObservation>;
};

export type ConnectorDiagnosticsReport = {
  families: ConnectorFamilyDiagnostic[];
  generatedAt: string;
};

const BANK_NOT_CONFIGURED_NOTICE =
  "La connexion bancaire n'est pas configurée sur ce serveur : aucune valeur d'environnement n'est affichée ici.";

function firstByConnection<T extends { connectionId: string }>(rows: readonly T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const row of rows) {
    if (!map.has(row.connectionId)) map.set(row.connectionId, row);
  }
  return map;
}

function decimalText(value: { toFixed(digits: number): string } | null): string | null {
  return value === null ? null : value.toFixed(2);
}

function requiredScopesFor(provider: "GITHUB" | "GITLAB"): readonly string[] {
  return provider === "GITHUB"
    ? createGitHubAdapter().requiredScopes
    : createGitLabAdapter().requiredScopes;
}

async function readIntegrations(workspaceId: string): Promise<IntegrationObservation[]> {
  const prisma = getPrisma();
  const connections = await listConnections(workspaceId);
  if (connections.length === 0) return [];

  const [runs, cacheRows, actionsRows, computeRows] = await Promise.all([
    Promise.all(
      connections.map((connection) =>
        prisma.syncRun.findFirst({
          where: { connectionId: connection.id, connection: { workspaceId } },
          orderBy: [{ startedAt: "desc" }, { id: "desc" }],
          select: { status: true, startedAt: true, finishedAt: true, errorSummary: true },
        }),
      ),
    ),
    prisma.providerCacheEntry.groupBy({
      by: ["connectionId"],
      where: { connection: { workspaceId } },
      _count: { _all: true },
      _max: { checkedAt: true },
    }),
    prisma.actionsBillingSnapshot.findMany({
      where: { connection: { workspaceId } },
      orderBy: [{ periodStart: "desc" }, { fetchedAt: "desc" }],
      select: {
        connectionId: true,
        state: true,
        periodStart: true,
        periodEnd: true,
        totalMinutesUsed: true,
        includedMinutes: true,
        paidMinutesUsed: true,
        spendingLimitMinutes: true,
        currency: true,
      },
    }),
    prisma.ciUsageSnapshot.findMany({
      where: { connection: { workspaceId } },
      orderBy: [{ periodStart: "desc" }, { fetchedAt: "desc" }],
      select: {
        connectionId: true,
        state: true,
        periodStart: true,
        periodEnd: true,
        minutesUsed: true,
        purchasedMinutes: true,
        currency: true,
      },
    }),
  ]);

  const cacheByConnection = new Map<string, { entries: number; lastCheckedAt: Date | null }>();
  for (const row of cacheRows) {
    cacheByConnection.set(row.connectionId, {
      entries: row._count?._all ?? 0,
      lastCheckedAt: row._max?.checkedAt ?? null,
    });
  }
  const actionsByConnection = firstByConnection(actionsRows);
  const computeByConnection = firstByConnection(computeRows);

  return connections.map((connection, index) => {
    const run = runs[index];
    const actions = actionsByConnection.get(connection.id);
    const compute = computeByConnection.get(connection.id);

    let quota: IntegrationQuotaObservation | null = null;
    if (connection.provider === "GITHUB" && actions) {
      quota = {
        kind: "ACTIONS",
        state: actions.state as "OK" | "NOT_AUTHORISED" | "ERROR",
        periodStart: actions.periodStart,
        periodEnd: actions.periodEnd,
        totalMinutesUsed: decimalText(actions.totalMinutesUsed),
        includedMinutes: decimalText(actions.includedMinutes),
        paidMinutesUsed: decimalText(actions.paidMinutesUsed),
        spendingLimitMinutes: decimalText(actions.spendingLimitMinutes),
        currency: actions.currency.trim(),
      };
    } else if (connection.provider === "GITLAB" && compute) {
      quota = {
        kind: "COMPUTE",
        state: compute.state as "OK" | "NOT_AUTHORISED" | "ERROR",
        periodStart: compute.periodStart,
        periodEnd: compute.periodEnd,
        minutesUsed: decimalText(compute.minutesUsed),
        purchasedMinutes: decimalText(compute.purchasedMinutes),
        currency: compute.currency.trim(),
      };
    }

    return {
      id: connection.id,
      provider: connection.provider,
      label: connection.provider === "GITHUB" ? "GitHub" : "GitLab",
      detail: describeInstance(connection.provider, connection.instanceUrl),
      requiredScopes: requiredScopesFor(connection.provider),
      permissions: connection.permissions,
      status: connection.status,
      hasStoredToken: connection.hasStoredToken,
      lastSyncedAt: connection.lastSyncedAt,
      lastSyncError: connection.lastSyncError,
      latestRun: run
        ? {
            status: run.status as SyncRunStatus,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            errorSummary: run.errorSummary,
          }
        : null,
      cache: cacheByConnection.get(connection.id) ?? { entries: 0, lastCheckedAt: null },
      quota,
    };
  });
}

async function readAiProviders(workspaceId: string): Promise<AiObservation[]> {
  const connections = await listAiConnections(workspaceId);

  return connections.map((connection) => ({
    id: connection.id,
    label: AI_PROVIDER_LABELS[connection.provider].name,
    detail: connection.accountLabel,
    requiredScopes: ADAPTERS[connection.provider].requiredScopes,
    grantedScopes: connection.grantedScopes,
    status: connection.status,
    lastValidatedAt: connection.lastValidatedAt,
    lastValidationError: connection.lastValidationError,
    revokedAt: connection.revokedAt,
  }));
}

async function readBankConnections(workspaceId: string): Promise<BankObservation> {
  let configured = true;
  try {
    configured = getFinApiConfig() !== null;
  } catch {
    // A partial or invalid configuration reads as "not configured"; no value leaks.
    configured = false;
  }

  const rows = await getPrisma().bankConnection.findMany({
    where: { workspaceId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      bankName: true,
      status: true,
      authorisationExpiresAt: true,
      lastSyncedAt: true,
      lastSyncError: true,
      lastAttemptAt: true,
      syncAttemptDate: true,
      syncAttemptsCount: true,
    },
  });

  return {
    configured,
    connections: rows.map(
      (row): BankConnectionObservation => ({
        id: row.id,
        bankName: row.bankName,
        status: row.status as BankConnectionStatus,
        authorisationExpiresAt: row.authorisationExpiresAt,
        lastSyncedAt: row.lastSyncedAt,
        lastSyncError: row.lastSyncError,
        lastAttemptAt: row.lastAttemptAt,
        syncAttemptDate: row.syncAttemptDate,
        syncAttemptsCount: row.syncAttemptsCount,
      }),
    ),
  };
}

export const connectorProbes: ConnectorProbes = {
  integrations: readIntegrations,
  aiProviders: readAiProviders,
  bank: readBankConnections,
};

function family(
  type: ConnectorType,
  connectors: ConnectorFamilyDiagnostic["connectors"],
  notice: string | null = null,
): ConnectorFamilyDiagnostic {
  const meta = CONNECTOR_FAMILY_META[type];
  return { family: type, ...meta, notice, connectors };
}

async function attempt<T>(
  label: string,
  work: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    console.error(
      `[connector-diagnostics] ${label}: ${error instanceof Error ? error.name : typeof error}`,
    );
    return { ok: false };
  }
}

export async function readConnectorDiagnostics(
  workspace: ConnectorWorkspace,
  options: { probes?: Partial<ConnectorProbes>; now?: Date } = {},
): Promise<ConnectorDiagnosticsReport> {
  const probes: ConnectorProbes = { ...connectorProbes, ...options.probes };
  const now = options.now ?? new Date();
  const families: ConnectorFamilyDiagnostic[] = [];

  if (workspace.modules.includes("development")) {
    const result = await attempt("integrations", () => probes.integrations(workspace.id));
    families.push(
      family(
        "INTEGRATION",
        result.ok ? result.value.map((observation) => describeIntegration(observation, now)) : [],
        result.ok ? null : "État des connexions illisible pour le moment : réessayez plus tard.",
      ),
    );
  }

  if (workspace.modules.includes("ai-costs")) {
    const result = await attempt("ai-providers", () => probes.aiProviders(workspace.id));
    families.push(
      family(
        "AI_PROVIDER",
        result.ok ? result.value.map((observation) => describeAiConnection(observation, now)) : [],
        result.ok ? null : "État des clés fournisseur illisible pour le moment : réessayez plus tard.",
      ),
    );
  }

  if (workspace.modules.includes("budget") && isBankOwnerAllowed(workspace)) {
    const result = await attempt("bank", () => probes.bank(workspace.id));
    if (!result.ok) {
      families.push(
        family(
          "BANK",
          [],
          "État bancaire illisible pour le moment : réessayez plus tard.",
        ),
      );
    } else {
      families.push(
        family(
          "BANK",
          result.value.connections.map((observation) =>
            describeBankConnection(observation, result.value.configured, now),
          ),
          result.value.configured ? null : BANK_NOT_CONFIGURED_NOTICE,
        ),
      );
    }
  }

  return { families, generatedAt: now.toISOString() };
}
