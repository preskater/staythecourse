import { formatDateOnly, formatInstant, toDateOnlyString } from "@/lib/dates";
import type { AiConnectionStatus } from "@/modules/ai-costs/connections";
import {
  BANK_MANUAL_SYNC_COOLDOWN_SECONDS,
  BANK_MAX_UPDATES_PER_DAY,
  type BankConnectionStatus,
} from "@/modules/bank/domain";
import type {
  IntegrationProvider,
  IntegrationStatus,
  SyncRunStatus,
} from "@/modules/integrations/domain";
import { isSyncStale } from "@/modules/integrations/domain";

/**
 * Connector diagnostics (M19-03): pure state mapping and safe display strings.
 *
 * Nothing here performs I/O or reads a credential. Observations come from
 * workspace-scoped probes (`connector-run.ts`), which select no secret column.
 * Errors are translated from an allowlisted code shape only: any other text is
 * replaced by a generic sentence, so a raw provider payload can never reach the
 * page even if one were somehow stored.
 */

export const CONNECTOR_TYPES = ["INTEGRATION", "AI_PROVIDER", "BANK"] as const;
export type ConnectorType = (typeof CONNECTOR_TYPES)[number];

export const CONNECTOR_STATES = [
  "NOT_CONFIGURED",
  "NOT_CONNECTED",
  "NEVER_SYNCED",
  "OK",
  "STALE",
  "PARTIAL",
  "FAILED",
  "RATE_LIMITED",
  "REAUTH_REQUIRED",
  "PENDING",
  "REVOKED",
  "DISCONNECTED",
] as const;
export type ConnectorState = (typeof CONNECTOR_STATES)[number];

export const CONNECTOR_STATE_LABELS: Record<ConnectorState, string> = {
  NOT_CONFIGURED: "Non configuré",
  NOT_CONNECTED: "Non connecté",
  NEVER_SYNCED: "Jamais synchronisé",
  OK: "À jour",
  STALE: "Données anciennes",
  PARTIAL: "Synchronisation partielle",
  FAILED: "Échec",
  RATE_LIMITED: "Limité par le fournisseur",
  REAUTH_REQUIRED: "Réautorisation requise",
  PENDING: "Autorisation en cours",
  REVOKED: "Révoqué",
  DISCONNECTED: "Déconnecté",
};

export const CONNECTOR_STATE_TONES: Record<
  ConnectorState,
  "neutral" | "positive" | "warning" | "negative"
> = {
  NOT_CONFIGURED: "neutral",
  NOT_CONNECTED: "neutral",
  NEVER_SYNCED: "neutral",
  OK: "positive",
  STALE: "warning",
  PARTIAL: "warning",
  FAILED: "negative",
  RATE_LIMITED: "warning",
  REAUTH_REQUIRED: "warning",
  PENDING: "warning",
  REVOKED: "neutral",
  DISCONNECTED: "neutral",
};

export const CONNECTOR_FAMILY_META: Record<
  ConnectorType,
  {
    title: string;
    description: string;
    setupHref: string;
    setupLabel: string;
    emptyTitle: string;
    emptyDescription: string;
  }
> = {
  INTEGRATION: {
    title: "Dépôts GitHub et GitLab",
    description:
      "Connexions de développement en lecture seule : jetons chiffrés, synchronisation bornée.",
    setupHref: "/integrations",
    setupLabel: "Gérer les intégrations",
    emptyTitle: "Aucune connexion GitHub ou GitLab",
    emptyDescription:
      "Connectez GitHub ou GitLab depuis la page Intégrations pour suivre les dépôts, l'activité et la CI.",
  },
  AI_PROVIDER: {
    title: "Fournisseurs IA",
    description:
      "Clés de lecture de l'usage et des coûts, chiffrées et jamais renvoyées au navigateur.",
    setupHref: "/ai-costs/connections",
    setupLabel: "Gérer les clés",
    emptyTitle: "Aucune clé de fournisseur IA",
    emptyDescription:
      "Ajoutez une clé depuis la page des clés des fournisseurs IA pour importer l'usage et les coûts.",
  },
  BANK: {
    title: "Connexion bancaire (finAPI)",
    description:
      "Comptes en lecture seule par le formulaire hébergé ; aucun identifiant bancaire n'est stocké.",
    setupHref: "/budget/bank",
    setupLabel: "Gérer la banque",
    emptyTitle: "Aucune banque connectée",
    emptyDescription:
      "Connectez une banque depuis la page Connexion bancaire pour importer les opérations.",
  },
};

export const INTEGRATION_STALE_HOURS = 24;
export const AI_VALIDATION_STALE_HOURS = 7 * 24;
export const BANK_STALE_HOURS = 48;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const BANK_REREAD_DAYS = 7;

/* -------------------------------------------------------------------------- */
/* Safe error translation                                                      */
/* -------------------------------------------------------------------------- */

/** Only a bare code, optionally followed by its HTTP status, is ever interpreted. */
const SAFE_CODE_PATTERN = /^([A-Z][A-Z0-9_]*)(?: \(HTTP ([1-5]\d{2})\))?$/;

const SAFE_ERROR_MESSAGES: Record<string, string> = {
  UNAUTHORIZED: "Jeton ou clé refusé par le fournisseur (expiré, invalide ou révoqué).",
  FORBIDDEN: "Le jeton ou la clé n'a pas la permission de lecture nécessaire.",
  NOT_FOUND: "Ressource introuvable chez le fournisseur.",
  RATE_LIMITED: "Limite de débit ou quota atteint chez le fournisseur : réessayez plus tard.",
  NETWORK: "Fournisseur injoignable (erreur réseau).",
  HTTP_ERROR: "Le fournisseur a répondu par une erreur HTTP.",
  INVALID_RESPONSE: "Réponse du fournisseur inattendue ou illisible.",
  REAUTH_REQUIRED: "Consentement bancaire expiré : une réautorisation est nécessaire.",
  UNEXPECTED_ERROR: "Erreur inattendue pendant la synchronisation.",
  PARTIAL: "Synchronisation partielle : certaines données n'ont pas été lues.",
  TRANSACTIONS_TRUNCATED:
    "Liste des opérations tronquée : certaines opérations n'ont pas été lues.",
  ACCOUNT_ARCHIVED: "Compte bancaire interne archivé : la synchronisation l'a refusé.",
  CURRENCY_MISMATCH: "Devise du compte bancaire différente de celle du compte interne.",
  DB_WRITE_FAILED: "Enregistrement local des opérations impossible.",
  IDENTITY_UNREADABLE: "Identité finAPI illisible : la banque doit être reconnectée.",
  NO_MAPPING: "Aucun compte bancaire lié : rien à importer.",
  NOT_CONFIGURED: "La connexion bancaire n'est pas configurée sur ce serveur.",
  NOT_CONNECTED: "La connexion n'est pas active.",
  DAILY_LIMIT: "Limite de quatre actualisations bancaires par jour atteinte.",
  REFRESH_COOLDOWN: "Patientez une minute avant de relancer une synchronisation manuelle.",
  SKIPPED_RUNNING: "Une synchronisation est déjà en cours pour cette connexion.",
  NO_TOKEN: "Aucun jeton lisible n'est enregistré : reconnectez cette connexion.",
  UNREADABLE: "Clé enregistrée illisible (clé de chiffrement changée) : remplacez-la.",
  INTERNAL: "Erreur interne pendant la vérification.",
};

export type SafeConnectorError = { code: string | null; message: string };

/**
 * Translates a stored safe error without ever echoing its raw text.
 *
 * An allowlisted code shape is mapped to a fixed French sentence; anything else
 * (a raw provider body, a token pasted into a message, an unknown error) becomes
 * a generic sentence.
 */
export function safeConnectorError(raw: string | null | undefined): SafeConnectorError | null {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return null;
  }

  const match = SAFE_CODE_PATTERN.exec(raw.trim());
  if (!match) {
    return { code: null, message: "Erreur fournisseur (code non reconnu)." };
  }

  const code = match[1];
  const status = match[2];
  const base = SAFE_ERROR_MESSAGES[code];
  if (!base) {
    return { code: "UNKNOWN", message: "Erreur fournisseur (code non répertorié)." };
  }

  return { code, message: status ? `${base} (HTTP ${status})` : base };
}

/* -------------------------------------------------------------------------- */
/* Observations (safe, credential-free inputs from the probes)                 */
/* -------------------------------------------------------------------------- */

export type IntegrationQuotaObservation =
  | {
      kind: "ACTIONS";
      state: "OK" | "NOT_AUTHORISED" | "ERROR";
      periodStart: Date;
      periodEnd: Date;
      totalMinutesUsed: string | null;
      includedMinutes: string | null;
      paidMinutesUsed: string | null;
      spendingLimitMinutes: string | null;
      currency: string;
    }
  | {
      kind: "COMPUTE";
      state: "OK" | "NOT_AUTHORISED" | "ERROR";
      periodStart: Date;
      periodEnd: Date;
      minutesUsed: string | null;
      purchasedMinutes: string | null;
      currency: string;
    };

export type IntegrationObservation = {
  id: string;
  provider: IntegrationProvider;
  label: string;
  detail: string;
  requiredScopes: readonly string[];
  permissions: readonly string[];
  status: IntegrationStatus;
  hasStoredToken: boolean;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
  latestRun: {
    status: SyncRunStatus;
    startedAt: Date;
    finishedAt: Date | null;
    errorSummary: string | null;
  } | null;
  cache: { entries: number; lastCheckedAt: Date | null };
  quota: IntegrationQuotaObservation | null;
};

export type AiObservation = {
  id: string;
  label: string;
  detail: string | null;
  requiredScopes: readonly string[];
  grantedScopes: readonly string[] | null;
  status: AiConnectionStatus;
  lastValidatedAt: Date | null;
  lastValidationError: string | null;
  revokedAt: Date | null;
};

export type BankConnectionObservation = {
  id: string;
  bankName: string;
  status: BankConnectionStatus;
  authorisationExpiresAt: Date | null;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
  lastAttemptAt: Date | null;
  syncAttemptDate: Date | null;
  syncAttemptsCount: number;
};

export type BankObservation = {
  configured: boolean;
  connections: BankConnectionObservation[];
};

/* -------------------------------------------------------------------------- */
/* Diagnostics DTO                                                             */
/* -------------------------------------------------------------------------- */

export type ConnectorDiagnostic = {
  id: string;
  connectorType: ConnectorType;
  name: string;
  detail: string | null;
  state: ConnectorState;
  stateLabel: string;
  stateTone: "neutral" | "positive" | "warning" | "negative";
  permissions: string;
  quota: string;
  rateLimit: string;
  position: string;
  freshness: string;
  /** Safe translated message, or null when no error is stored. */
  error: string | null;
  retryable: boolean;
  retryLabel: string;
  reconnectHref: string;
  reconnectLabel: string;
};

export type ConnectorFamilyDiagnostic = {
  family: ConnectorType;
  title: string;
  description: string;
  setupHref: string;
  setupLabel: string;
  notice: string | null;
  emptyTitle: string;
  emptyDescription: string;
  connectors: ConnectorDiagnostic[];
};

function isOlderThan(date: Date, now: Date, hours: number): boolean {
  return now.getTime() - date.getTime() > hours * HOUR_MS;
}

function attemptsToday(observation: BankConnectionObservation, now: Date): number {
  if (observation.syncAttemptDate === null) return 0;
  return toDateOnlyString(observation.syncAttemptDate) === toDateOnlyString(now)
    ? observation.syncAttemptsCount
    : 0;
}

/* -------------------------------------------------------------------------- */
/* State mapping                                                               */
/* -------------------------------------------------------------------------- */

export function integrationConnectorState(
  observation: IntegrationObservation,
  now: Date,
): ConnectorState {
  if (observation.status === "NOT_CONNECTED" || !observation.hasStoredToken) {
    return "NOT_CONNECTED";
  }

  const code =
    safeConnectorError(observation.latestRun?.errorSummary ?? observation.lastSyncError)?.code ??
    null;

  if (observation.status === "ERROR" || observation.latestRun?.status === "FAILED") {
    return code === "RATE_LIMITED" ? "RATE_LIMITED" : "FAILED";
  }

  if (observation.latestRun?.status === "PARTIAL") {
    return code === "RATE_LIMITED" ? "RATE_LIMITED" : "PARTIAL";
  }

  if (observation.lastSyncedAt === null) {
    return "NEVER_SYNCED";
  }

  return isSyncStale(observation.lastSyncedAt, now, INTEGRATION_STALE_HOURS) ? "STALE" : "OK";
}

export function aiConnectorState(observation: AiObservation, now: Date): ConnectorState {
  if (observation.revokedAt !== null || observation.status === "REVOKED") {
    return "REVOKED";
  }

  const code = safeConnectorError(observation.lastValidationError)?.code ?? null;
  if (observation.status === "INVALID") {
    return code === "RATE_LIMITED" ? "RATE_LIMITED" : "FAILED";
  }

  if (observation.lastValidatedAt === null) {
    return "NEVER_SYNCED";
  }

  return isOlderThan(observation.lastValidatedAt, now, AI_VALIDATION_STALE_HOURS)
    ? "STALE"
    : "OK";
}

export function bankConnectorState(
  observation: BankConnectionObservation,
  configured: boolean,
  now: Date,
): ConnectorState {
  if (!configured) {
    return "NOT_CONFIGURED";
  }

  switch (observation.status) {
    case "PENDING":
      return "PENDING";
    case "DISCONNECTED":
      return "DISCONNECTED";
    case "REAUTH_REQUIRED":
      return "REAUTH_REQUIRED";
    case "ERROR": {
      const code = safeConnectorError(observation.lastSyncError)?.code ?? null;
      return code === "RATE_LIMITED" ? "RATE_LIMITED" : "FAILED";
    }
    case "CONNECTED": {
      const code = safeConnectorError(observation.lastSyncError)?.code ?? null;
      if (code === "RATE_LIMITED") return "RATE_LIMITED";
      if (observation.lastSyncError !== null) {
        return code === "PARTIAL" ? "PARTIAL" : "FAILED";
      }
      if (attemptsToday(observation, now) >= BANK_MAX_UPDATES_PER_DAY) {
        return "RATE_LIMITED";
      }
      if (observation.lastSyncedAt === null) {
        return "NEVER_SYNCED";
      }
      return isOlderThan(observation.lastSyncedAt, now, BANK_STALE_HOURS) ? "STALE" : "OK";
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Display descriptions                                                        */
/* -------------------------------------------------------------------------- */

function withState(
  base: Omit<ConnectorDiagnostic, "state" | "stateLabel" | "stateTone">,
  state: ConnectorState,
): ConnectorDiagnostic {
  return {
    ...base,
    state,
    stateLabel: CONNECTOR_STATE_LABELS[state],
    stateTone: CONNECTOR_STATE_TONES[state],
  };
}

function formatScopes(required: readonly string[]): string {
  return required.length > 0 ? required.join(", ") : "aucune déclarée";
}

function formatIntegrationQuota(quota: IntegrationQuotaObservation | null): string {
  if (quota === null) {
    return "Aucun quota lu pour cette connexion.";
  }

  if (quota.kind === "ACTIONS") {
    if (quota.state === "NOT_AUTHORISED") {
      return "Actions GitHub : permission de facturation absente (non autorisé).";
    }
    if (quota.state === "ERROR") {
      return "Actions GitHub : quota illisible (erreur fournisseur).";
    }
    const parts = [
      `${quota.totalMinutesUsed ?? "—"} min utilisées`,
      quota.includedMinutes !== null ? `sur ${quota.includedMinutes} incluses` : null,
      quota.paidMinutesUsed !== null ? `${quota.paidMinutesUsed} payées` : null,
      quota.spendingLimitMinutes !== null ? `plafond ${quota.spendingLimitMinutes} min` : null,
    ].filter(Boolean);
    return `Actions GitHub : ${parts.join(", ")} (${formatDateOnly(quota.periodStart)} → ${formatDateOnly(new Date(quota.periodEnd.getTime() - DAY_MS))}).`;
  }

  if (quota.state === "NOT_AUTHORISED") {
    return "Compute GitLab : quota non autorisé.";
  }
  if (quota.state === "ERROR") {
    return "Compute GitLab : quota illisible (erreur fournisseur).";
  }
  const parts = [
    `${quota.minutesUsed ?? "—"} min utilisées`,
    quota.purchasedMinutes !== null ? `sur ${quota.purchasedMinutes} achetées` : null,
  ].filter(Boolean);
  return `Compute GitLab : ${parts.join(", ")} (${formatDateOnly(quota.periodStart)} → ${formatDateOnly(new Date(quota.periodEnd.getTime() - DAY_MS))}).`;
}

export function describeIntegration(
  observation: IntegrationObservation,
  now: Date,
): ConnectorDiagnostic {
  const state = integrationConnectorState(observation, now);
  const runtimeError = safeConnectorError(observation.latestRun?.errorSummary);
  const connectionError = safeConnectorError(observation.lastSyncError);
  const safe = runtimeError ?? connectionError;
  const fallbackError =
    state === "FAILED"
      ? "La dernière synchronisation a échoué sans code enregistré."
      : state === "PARTIAL"
        ? "La dernière synchronisation est partielle."
        : null;

  const permissions =
    observation.permissions.length > 0
      ? `Accordées : ${observation.permissions.join(", ")} · lecture seule requise : ${formatScopes(observation.requiredScopes)}.`
      : `Non communiquées par le fournisseur · lecture seule requise : ${formatScopes(observation.requiredScopes)}.`;

  const position =
    observation.cache.entries > 0 && observation.cache.lastCheckedAt !== null
      ? `${observation.cache.entries} ressource(s) en cache conditionnel, dernière vérification le ${formatInstant(observation.cache.lastCheckedAt)}.`
      : "Aucune ressource en cache conditionnel : chaque passage relit depuis le début.";

  const attempt =
    observation.latestRun !== null
      ? ` Dernière tentative : ${formatInstant(observation.latestRun.startedAt)}.`
      : "";
  const freshness = observation.lastSyncedAt
    ? `Dernière réussite : ${formatInstant(observation.lastSyncedAt)}.${attempt}`
    : `Aucune synchronisation réussie.${attempt}`;

  return withState(
    {
      id: observation.id,
      connectorType: "INTEGRATION",
      name: observation.label,
      detail: observation.detail,
      permissions,
      quota: formatIntegrationQuota(observation.quota),
      rateLimit:
        safe?.code === "RATE_LIMITED"
          ? "Limite fournisseur atteinte (RATE_LIMITED)."
          : "Aucune limite signalée.",
      position,
      freshness,
      error: safe?.message ?? fallbackError,
      retryable: observation.hasStoredToken && state !== "NOT_CONNECTED",
      retryLabel: "Relancer la synchronisation",
      reconnectHref: "/integrations",
      reconnectLabel: "Reconnecter le jeton",
    },
    state,
  );
}

export function describeAiConnection(
  observation: AiObservation,
  now: Date,
): ConnectorDiagnostic {
  const state = aiConnectorState(observation, now);
  const safe = safeConnectorError(observation.lastValidationError);

  const permissions =
    observation.grantedScopes === null
      ? `Non communiquées par le fournisseur · lecture seule requise : ${formatScopes(observation.requiredScopes)}.`
      : observation.grantedScopes.length === 0
        ? `Aucune permission rapportée · requises : ${formatScopes(observation.requiredScopes)}.`
        : `Accordées : ${observation.grantedScopes.join(", ")} · requises : ${formatScopes(observation.requiredScopes)}.`;

  return withState(
    {
      id: observation.id,
      connectorType: "AI_PROVIDER",
      name: observation.label,
      detail: observation.detail,
      permissions,
      quota: "Non suivi : aucun quota fournisseur n'est enregistré.",
      rateLimit:
        safe?.code === "RATE_LIMITED"
          ? "Limite fournisseur atteinte (RATE_LIMITED)."
          : "Aucune limite signalée.",
      position: "Non suivi : aucun curseur n'est persisté pour ce connecteur.",
      freshness: observation.lastValidatedAt
        ? `Dernière vérification : ${formatInstant(observation.lastValidatedAt)}.`
        : "Jamais vérifiée.",
      error:
        safe?.message ??
        (state === "FAILED" ? "La dernière vérification de la clé a échoué." : null),
      retryable: state !== "REVOKED",
      retryLabel: "Revérifier la clé",
      reconnectHref: "/ai-costs/connections",
      reconnectLabel: "Remplacer la clé",
    },
    state,
  );
}

function consentText(expiresAt: Date | null, now: Date): string {
  if (expiresAt === null) {
    return "Expiration du consentement non communiquée.";
  }
  if (expiresAt.getTime() < now.getTime()) {
    return `Consentement expiré le ${formatDateOnly(expiresAt)}.`;
  }
  return `Consentement valable jusqu'au ${formatDateOnly(expiresAt)}.`;
}

export function describeBankConnection(
  observation: BankConnectionObservation,
  configured: boolean,
  now: Date,
): ConnectorDiagnostic {
  const state = bankConnectorState(observation, configured, now);
  const safe = safeConnectorError(observation.lastSyncError);
  const attempts = attemptsToday(observation, now);
  const cooldown =
    observation.lastAttemptAt !== null &&
    now.getTime() - observation.lastAttemptAt.getTime() <
      BANK_MANUAL_SYNC_COOLDOWN_SECONDS * 1000;

  const rateLimit =
    safe?.code === "RATE_LIMITED"
      ? "Limite fournisseur atteinte (RATE_LIMITED)."
      : attempts >= BANK_MAX_UPDATES_PER_DAY
        ? `Quota quotidien atteint (${attempts}/${BANK_MAX_UPDATES_PER_DAY}).`
        : cooldown
          ? "Relance manuelle en attente (moins d'une minute depuis la dernière tentative)."
          : "Aucune limite signalée.";

  const position = observation.lastSyncedAt
    ? `Fenêtre relue depuis le ${formatDateOnly(new Date(observation.lastSyncedAt.getTime() - BANK_REREAD_DAYS * DAY_MS))} (dernière réussite moins ${BANK_REREAD_DAYS} jours).`
    : "Lecture depuis le début (aucune synchronisation réussie).";

  const attempt =
    observation.lastAttemptAt !== null
      ? ` Dernière tentative : ${formatInstant(observation.lastAttemptAt)}.`
      : "";
  const freshness = observation.lastSyncedAt
    ? `Dernière réussite : ${formatInstant(observation.lastSyncedAt)}.${attempt}`
    : `Aucune synchronisation réussie.${attempt}`;

  return withState(
    {
      id: observation.id,
      connectorType: "BANK",
      name: observation.bankName,
      detail: null,
      permissions: `Lecture seule (AIS), aucun identifiant bancaire stocké. ${consentText(observation.authorisationExpiresAt, now)}`,
      quota: `Mises à jour bancaires : ${attempts}/${BANK_MAX_UPDATES_PER_DAY} aujourd'hui.`,
      rateLimit,
      position,
      freshness,
      error:
        safe?.message ??
        (state === "FAILED" ? "La dernière synchronisation a échoué sans code enregistré." : null),
      retryable: configured && observation.status === "CONNECTED",
      retryLabel: "Relancer la synchronisation",
      reconnectHref: "/budget/bank",
      reconnectLabel: state === "REAUTH_REQUIRED" ? "Réautoriser" : "Reconnecter la banque",
    },
    state,
  );
}
