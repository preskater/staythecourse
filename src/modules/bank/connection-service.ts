import { randomBytes } from "node:crypto";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  BANK_AUTHORIZATION_TTL_MINUTES,
  BANK_CALLBACK_STATUSES,
  authorizationUrls,
  callbackOutcome,
  mapFinApiConnectionStatus,
  type BankAuthorizationAction,
  type BankCallbackOutcome,
  type BankCallbackPayload,
  type BankCallbackStatus,
} from "./domain";
import { getFinApiConfig, type FinApiConfig } from "./config";
import {
  createFinApiClient,
  FinApiError,
  type FinApiClient,
} from "./finapi-client";
import {
  claimAuthorizationState,
  createAuthorizationState,
  createPendingConnection,
  finaliseConnection,
  findConnectionForWorkspace,
  findStateForCallback,
  markConnectionDisconnected,
  markConnectionStatus,
  type BankAuthorizationStateRecord,
} from "./repository";

/**
 * Bank connection lifecycle (M20-02).
 *
 * The hosted form owns the bank credentials and the SCA; this service only creates
 * the local PENDING connection, the finAPI user identity, the single-use state and
 * the two URLs. Finalisation resolves the connection server-side through finAPI and
 * never imports transactions inline (that is M20-04).
 */

const NOT_CONFIGURED =
  "La connexion bancaire n'est pas configurée sur ce serveur.";
const START_FAILED =
  "La connexion bancaire n'a pas pu être préparée. Réessayez dans un instant.";
const REAUTH_INCOMPLETE =
  "Cette connexion ne peut pas être réautorisée : reconnectez la banque.";

export type BankAuthorizationStart =
  | { status: "ok"; url: string }
  | { status: "error"; message: string };

export type BankFinalisationStatus =
  | "CONNECTED"
  | "REAUTH_REQUIRED"
  | "ERROR"
  | "PENDING";

export type BankFinalisation = {
  status: BankFinalisationStatus;
  connectionId: string;
};

export type BankDisconnectResult =
  | { status: "ok" }
  | { status: "error"; message: string };

type BankContext = { config: FinApiConfig; client: FinApiClient };

function bankContext(): BankContext | null {
  try {
    const config = getFinApiConfig();

    if (!config) {
      return null;
    }

    return { config, client: createFinApiClient({ config }) };
  } catch (error) {
    // A partial or invalid configuration behaves as "not configured" for the owner;
    // the operator sees the error type, never a value.
    console.error(
      `[bank] configuration invalid: ${error instanceof Error ? error.name : "unknown"}`,
    );
    return null;
  }
}

function stateExpiry(): Date {
  return new Date(Date.now() + BANK_AUTHORIZATION_TTL_MINUTES * 60_000);
}

function errorCode(error: unknown): string {
  return error instanceof FinApiError ? error.code : "UNEXPECTED_ERROR";
}

function actionFor(action: BankAuthorizationAction) {
  return action === "REAUTHORIZE" ? "bank.reauthorize" : "bank.connect";
}

async function audit(
  workspaceId: string,
  actorId: string,
  action: "bank.connect" | "bank.reauthorize" | "bank.disconnect" | "bank.access_refused",
  entityId: string | null,
  outcome: "SUCCESS" | "REFUSED" | "FAILED",
  metadata: Record<string, string | number | boolean> = {},
): Promise<void> {
  await recordAuditEventSafely({
    workspaceId,
    actorId,
    action,
    entityType: "BANK_CONNECTION",
    entityId,
    outcome,
    metadata,
  });
}

/** Creates the finAPI identity and the hosted import form for a new connection. */
export async function startConnectionAuthorization(input: {
  workspaceId: string;
  userId: string;
  sessionId: string;
  bankId: string;
}): Promise<BankAuthorizationStart> {
  const context = bankContext();
  if (!context) {
    return { status: "error", message: NOT_CONFIGURED };
  }

  const { config, client } = context;
  let connectionId: string | null = null;

  try {
    const bank = await client.getBank(input.bankId);
    const username = `stc_${randomBytes(16).toString("hex")}`;
    const password = randomBytes(32).toString("base64url");

    await client.createUser({ username, password });
    const userToken = await client.createUserToken({ username, password });

    const stateId = randomBytes(32).toString("base64url");
    const urls = authorizationUrls(config, stateId);
    const form = await client.createBankConnectionImportWebForm({
      userToken,
      bankId: bank.externalId,
      bankConnectionName: "staythecourse",
      callbackUrl: urls.callbackUrl,
      redirectUrl: config.webFormRedirect ? urls.returnUrl : undefined,
    });

    const connection = await createPendingConnection({
      workspaceId: input.workspaceId,
      bankName: bank.name,
      username,
      password,
      authorisationExpiresAt: form.expiresAt,
    });
    connectionId = connection.id;

    await createAuthorizationState({
      id: stateId,
      workspaceId: input.workspaceId,
      userId: input.userId,
      sessionId: input.sessionId,
      connectionId: connection.id,
      action: "CONNECT",
      webFormId: form.id,
      expiresAt: stateExpiry(),
    });

    await audit(input.workspaceId, input.userId, "bank.connect", connection.id, "SUCCESS", {
      phase: "started",
      status: "PENDING",
    });

    return { status: "ok", url: form.url };
  } catch (error) {
    const code = errorCode(error);

    if (connectionId) {
      await markConnectionStatus({
        connectionId,
        status: "ERROR",
        lastSyncError: code,
      }).catch(() => undefined);
    }

    await audit(input.workspaceId, input.userId, "bank.connect", connectionId, "FAILED", {
      phase: "started",
      code,
    });

    return { status: "error", message: START_FAILED };
  }
}

/** Creates a hosted update form for an existing connection needing new consent. */
export async function startReauthorization(input: {
  workspaceId: string;
  userId: string;
  sessionId: string;
  connectionId: string;
}): Promise<BankAuthorizationStart> {
  const context = bankContext();
  if (!context) {
    return { status: "error", message: NOT_CONFIGURED };
  }

  const { config, client } = context;
  const connection = await findConnectionForWorkspace(
    input.workspaceId,
    input.connectionId,
  );

  if (!connection) {
    return { status: "error", message: "Connexion bancaire introuvable." };
  }

  if (connection.status !== "REAUTH_REQUIRED" && connection.status !== "ERROR") {
    return {
      status: "error",
      message: "Cette connexion ne nécessite pas de réautorisation.",
    };
  }

  if (!connection.externalConnectionId || !connection.identity) {
    await markConnectionStatus({
      connectionId: connection.id,
      status: "ERROR",
      lastSyncError: "IDENTITY_UNREADABLE",
    });
    return { status: "error", message: REAUTH_INCOMPLETE };
  }

  try {
    const userToken = await client.createUserToken(connection.identity);
    const stateId = randomBytes(32).toString("base64url");
    const urls = authorizationUrls(config, stateId);
    const form = await client.createBankConnectionUpdateWebForm({
      userToken,
      bankConnectionId: connection.externalConnectionId,
      callbackUrl: urls.callbackUrl,
      redirectUrl: config.webFormRedirect ? urls.returnUrl : undefined,
    });

    await createAuthorizationState({
      id: stateId,
      workspaceId: input.workspaceId,
      userId: input.userId,
      sessionId: input.sessionId,
      connectionId: connection.id,
      action: "REAUTHORIZE",
      webFormId: form.id,
      expiresAt: stateExpiry(),
    });

    await audit(
      input.workspaceId,
      input.userId,
      "bank.reauthorize",
      connection.id,
      "SUCCESS",
      { phase: "started", status: connection.status },
    );

    return { status: "ok", url: form.url };
  } catch (error) {
    const code = errorCode(error);

    await markConnectionStatus({
      connectionId: connection.id,
      status: "ERROR",
      lastSyncError: code,
    }).catch(() => undefined);

    await audit(
      input.workspaceId,
      input.userId,
      "bank.reauthorize",
      connection.id,
      "FAILED",
      { phase: "started", code },
    );

    return { status: "error", message: START_FAILED };
  }
}

/**
 * Resolves a finalised hosted form through finAPI and stores the connection state.
 *
 * Called by the server callback (with the callback body) and by the browser return
 * (which asks finAPI for the form status). Both paths are idempotent: a duplicate
 * callback re-reads the same connection and writes the same values.
 */
export async function finaliseAuthorizationState(input: {
  state: BankAuthorizationStateRecord;
  outcome?: BankCallbackOutcome;
}): Promise<BankFinalisation> {
  const context = bankContext();
  if (!context) {
    return { status: "ERROR", connectionId: input.state.connectionId };
  }

  const { client } = context;
  const { state } = input;

  // A final failure reported by finAPI needs no token and no further call.
  if (input.outcome && input.outcome.status !== "COMPLETED") {
    return finaliseFailedOutcome(state, input.outcome);
  }

  const credentials = state.connection.identity;

  if (!credentials) {
    return finaliseWithoutIdentity(state);
  }

  try {
    const userToken = await client.createUserToken(credentials);
    const outcome =
      input.outcome ??
      (await outcomeFromWebForm(client, userToken, state.webFormId));

    if (!outcome) {
      return { status: "PENDING", connectionId: state.connectionId };
    }

    if (outcome.status !== "COMPLETED") {
      return finaliseFailedOutcome(state, outcome);
    }

    const externalConnectionId =
      outcome.bankConnectionId ??
      (await client.getWebForm({ userToken, webFormId: state.webFormId }))
        .bankConnectionId;

    if (!externalConnectionId) {
      return finaliseFailedOutcome(state, {
        ...outcome,
        status: "COMPLETED_WITH_ERROR",
      });
    }

    const detail = await client.getBankConnection({
      userToken,
      externalConnectionId,
    });
    const status = mapFinApiConnectionStatus(detail.status);

    await finaliseConnection({
      connectionId: state.connectionId,
      workspaceId: state.workspaceId,
      externalConnectionId,
      bankName: detail.bankName,
      status,
      authorisationExpiresAt: detail.authorisationExpiresAt,
      lastSyncError: status === "ERROR" ? "FINAPI_CONNECTION_ERROR" : null,
    });

    await audit(
      state.workspaceId,
      state.userId,
      actionFor(state.action),
      state.connectionId,
      status === "ERROR" ? "FAILED" : "SUCCESS",
      { phase: "finalised", status },
    );

    return {
      status:
        status === "REAUTH_REQUIRED" || status === "ERROR"
          ? status
          : "CONNECTED",
      connectionId: state.connectionId,
    };
  } catch (error) {
    const code = errorCode(error);
    const status =
      state.action === "REAUTHORIZE" ? "REAUTH_REQUIRED" : "ERROR";

    await markConnectionStatus({
      connectionId: state.connectionId,
      status,
      lastSyncError: code,
    }).catch(() => undefined);

    await audit(
      state.workspaceId,
      state.userId,
      actionFor(state.action),
      state.connectionId,
      "FAILED",
      { phase: "finalised", code },
    );

    return { status, connectionId: state.connectionId };
  }
}

async function finaliseWithoutIdentity(
  state: BankAuthorizationStateRecord,
): Promise<BankFinalisation> {
  const status = state.action === "REAUTHORIZE" ? "REAUTH_REQUIRED" : "ERROR";

  await markConnectionStatus({
    connectionId: state.connectionId,
    status,
    lastSyncError: "IDENTITY_UNREADABLE",
  }).catch(() => undefined);

  await audit(
    state.workspaceId,
    state.userId,
    actionFor(state.action),
    state.connectionId,
    "FAILED",
    { phase: "finalised", code: "IDENTITY_UNREADABLE" },
  );

  return { status, connectionId: state.connectionId };
}

async function finaliseFailedOutcome(
  state: BankAuthorizationStateRecord,
  outcome: BankCallbackOutcome,
): Promise<BankFinalisation> {
  const code = outcome.errorCode ?? `AUTHORIZATION_${outcome.status}`;
  const status: BankFinalisationStatus =
    state.action === "REAUTHORIZE" &&
    (outcome.status === "EXPIRED" || outcome.status === "ABORTED")
      ? "REAUTH_REQUIRED"
      : "ERROR";

  await markConnectionStatus({
    connectionId: state.connectionId,
    status,
    lastSyncError: code,
  });

  await audit(
    state.workspaceId,
    state.userId,
    actionFor(state.action),
    state.connectionId,
    status === "REAUTH_REQUIRED" ? "REFUSED" : "FAILED",
    { phase: "finalised", status, code },
  );

  return { status, connectionId: state.connectionId };
}

async function outcomeFromWebForm(
  client: FinApiClient,
  userToken: string,
  webFormId: string,
): Promise<BankCallbackOutcome | null> {
  const form = await client.getWebForm({ userToken, webFormId });

  if (!(BANK_CALLBACK_STATUSES as readonly string[]).includes(form.status)) {
    return null;
  }

  return {
    status: form.status as BankCallbackStatus,
    bankConnectionId: form.bankConnectionId,
    errorCode: null,
  };
}

/**
 * Server-to-server callback. The state query parameter identifies the attempt; the
 * body must name the same hosted form. No browser session exists here, so the
 * unguessable state and the server-side finAPI lookup are the authentication.
 */
export async function handleBankCallback(input: {
  stateId: string;
  payload: BankCallbackPayload;
}): Promise<BankFinalisation | null> {
  const state = await findStateForCallback(input.stateId);

  if (!state) {
    return null;
  }

  if (state.webFormId !== input.payload.webFormId) {
    await audit(
      state.workspaceId,
      state.userId,
      "bank.access_refused",
      state.connectionId,
      "REFUSED",
      { phase: "callback", code: "STATE_MISMATCH" },
    );
    return null;
  }

  const outcome = callbackOutcome(input.payload);

  // finAPI may report COMPLETED_WITH_ERROR while the hosted form is still
  // finalising; the form can become COMPLETED moments later. Re-read it rather
  // than freezing the connection in ERROR. The re-read also covers a duplicate
  // callback that arrives after the connection already succeeded.
  if (outcome.status === "COMPLETED_WITH_ERROR") {
    return finaliseAuthorizationState({ state });
  }

  return finaliseAuthorizationState({ state, outcome });
}

/** Browser return: consumes the state and resolves the form through finAPI. */
export async function handleBankReturn(input: {
  stateId: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
}): Promise<BankFinalisation | null> {
  const state = await claimAuthorizationState({
    id: input.stateId,
    workspaceId: input.workspaceId,
    userId: input.userId,
    sessionId: input.sessionId,
  });

  if (!state) {
    return null;
  }

  return finaliseAuthorizationState({ state });
}

/** Revokes the connection at finAPI, then forgets the credentials locally. */
export async function disconnectBankConnection(input: {
  workspaceId: string;
  userId: string;
  connectionId: string;
}): Promise<BankDisconnectResult> {
  const connection = await findConnectionForWorkspace(
    input.workspaceId,
    input.connectionId,
  );

  if (!connection) {
    return { status: "error", message: "Connexion bancaire introuvable." };
  }

  if (connection.identity && connection.externalConnectionId) {
    const context = bankContext();

    if (!context) {
      return { status: "error", message: NOT_CONFIGURED };
    }

    try {
      const userToken = await context.client.createUserToken(connection.identity);
      await context.client.deleteBankConnection({
        userToken,
        externalConnectionId: connection.externalConnectionId,
      });
    } catch (error) {
      if (!(error instanceof FinApiError && error.code === "NOT_FOUND")) {
        const code = errorCode(error);

        await markConnectionStatus({
          connectionId: connection.id,
          status: "ERROR",
          lastSyncError: code,
        }).catch(() => undefined);

        await audit(
          input.workspaceId,
          input.userId,
          "bank.disconnect",
          connection.id,
          "FAILED",
          { code },
        );

        return {
          status: "error",
          message:
            "La révocation a échoué. Réessayez, ou révoquez la connexion depuis le tableau de bord finAPI.",
        };
      }
    }
  }

  await markConnectionDisconnected(connection.id);
  await audit(
    input.workspaceId,
    input.userId,
    "bank.disconnect",
    connection.id,
    "SUCCESS",
    { status: "DISCONNECTED" },
  );

  return { status: "ok" };
}
