import { z } from "zod";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import type { AuditAction } from "@/modules/audit/domain";
import { ProviderError } from "@/modules/integrations/adapter";
import type { BillingProviderAdapter } from "@/modules/integrations/billing-adapter";
import { stripeAdapter } from "@/modules/integrations/stripe";
import {
  readBillingCredential,
  recordBillingValidation,
  revokeBillingCredential,
  saveBillingCredential,
} from "./billing-connections.repository";

/**
 * Billing-provider credential management (M16-02), mirroring M11-05.
 *
 * - A restricted key is submitted once, tested with the provider's adapter (`testAuth`)
 *   and stored encrypted only if the test passes. A refused key is never stored: a
 *   failed rotation leaves the previous credential untouched.
 * - The browser only ever receives `BillingConnectionSummary`: no key, not even a
 *   prefix or a masked form.
 * - Revocation erases the ciphertext here. The application never calls Stripe to delete
 *   a key: the owner revokes it in the Stripe dashboard.
 * - Connection, rotation, re-test and revocation each leave an audit entry with the
 *   provider and a safe code, never the key.
 */

export const BILLING_CONNECTION_PROVIDERS = ["STRIPE"] as const;
export type BillingProviderCode = (typeof BILLING_CONNECTION_PROVIDERS)[number];

export const BILLING_CONNECTION_STATUSES = ["VALID", "INVALID", "REVOKED"] as const;
export type BillingConnectionStatus = (typeof BILLING_CONNECTION_STATUSES)[number];

/** Everything the interface may show about a connection. Never the key. */
export type BillingConnectionSummary = {
  id: string;
  provider: BillingProviderCode;
  instanceUrl: string;
  accountLabel: string | null;
  /** `null` when the provider does not report permissions: unknown, not "none". */
  grantedScopes: string[] | null;
  /** `false` for a provider test/sandbox account. */
  live: boolean;
  status: BillingConnectionStatus;
  lastValidatedAt: Date | null;
  lastValidationError: string | null;
  credentialUpdatedAt: Date;
  revokedAt: Date | null;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
};

export const BILLING_PROVIDER_LABELS: Record<BillingProviderCode, { name: string; credential: string }> = {
  STRIPE: {
    name: "Stripe",
    credential: "Clé restreinte en lecture seule (Customers, Invoices, Credit notes, Charges, Refunds, Balance transactions)",
  },
};

export const BILLING_ADAPTERS: Record<BillingProviderCode, Pick<BillingProviderAdapter, "testAuth">> = {
  STRIPE: stripeAdapter,
};

/** French text for a safe error code; the code itself is what gets stored. */
export function describeBillingValidationError(code: string | null): string | null {
  if (code === null) return null;
  const messages: Record<string, string> = {
    UNAUTHORIZED: "Clé refusée par Stripe (invalide ou révoquée).",
    FORBIDDEN: "Clé reconnue mais sans la permission de lecture nécessaire.",
    RATE_LIMITED: "Stripe momentanément saturé : réessayez plus tard.",
    NETWORK: "Stripe injoignable : réessayez plus tard.",
    UNREADABLE: "Clé enregistrée illisible (clé de chiffrement changée) : remplacez-la.",
  };
  return messages[code] ?? "Stripe a répondu de façon inattendue.";
}

/** The key field is checked without ever being echoed in a message. */
export const billingConnectionInputSchema = z.object({
  provider: z.enum(BILLING_CONNECTION_PROVIDERS, { message: "Fournisseur inconnu." }),
  secret: z
    .string({ message: "Clé manquante." })
    .trim()
    .min(8, { message: "Clé trop courte." })
    .max(512, { message: "Clé trop longue." })
    .regex(/^\S+$/, { message: "La clé ne doit pas contenir d'espace." }),
});

export const billingConnectionIdSchema = z.string().min(1).max(64);

/** A provider refusal keeps its code; anything else is `INTERNAL`, so no message is reused. */
function safeCode(error: unknown): string {
  return error instanceof ProviderError ? error.code : "INTERNAL";
}

/** Codes meaning the provider rejected the credential itself, not a passing outage. */
const CREDENTIAL_REFUSED = new Set(["UNAUTHORIZED", "FORBIDDEN"]);

export type BillingConnectionDependencies = {
  adapters: Record<BillingProviderCode, Pick<BillingProviderAdapter, "testAuth">>;
  now: () => Date;
};

const DEFAULTS: BillingConnectionDependencies = { adapters: BILLING_ADAPTERS, now: () => new Date() };

type Actor = { workspaceId: string; actorId: string };

function audit(
  actor: Actor,
  action: AuditAction,
  outcome: "SUCCESS" | "FAILED",
  entityId: string | null,
  metadata: Record<string, unknown>,
) {
  return recordAuditEventSafely({
    workspaceId: actor.workspaceId,
    actorId: actor.actorId,
    action,
    entityType: "INTEGRATION",
    entityId,
    outcome,
    metadata: { kind: "billing_provider", ...metadata },
  });
}

export type ConnectBillingOutcome =
  | { status: "connected" | "rotated"; connectionId: string }
  | { status: "rejected"; code: string };

/** First connection or rotation: test first, store only a credential that passed. */
export async function connectBillingProvider(
  input: Actor & { provider: BillingProviderCode; secret: string },
  dependencies: Partial<BillingConnectionDependencies> = {},
): Promise<ConnectBillingOutcome> {
  const { adapters, now } = { ...DEFAULTS, ...dependencies };
  let auth;

  try {
    auth = await adapters[input.provider].testAuth({ token: input.secret, instanceUrl: "" });
  } catch (error) {
    const code = safeCode(error);
    await audit(input, "billing_connection.connect", "FAILED", null, { provider: input.provider, error: code });
    return { status: "rejected", code };
  }

  const saved = await saveBillingCredential(input.workspaceId, {
    provider: input.provider,
    instanceUrl: "",
    token: input.secret,
    accountLabel: auth.accountLabel,
    grantedScopes: auth.grantedScopes,
    live: auth.live,
    validatedAt: now(),
  });
  await audit(
    input,
    saved.rotated ? "billing_connection.rotate" : "billing_connection.connect",
    "SUCCESS",
    saved.id,
    { provider: input.provider },
  );

  return { status: saved.rotated ? "rotated" : "connected", connectionId: saved.id };
}

export type RevalidateBillingOutcome =
  | { status: "valid" }
  | { status: "invalid"; code: string }
  | { status: "unavailable"; code: string }
  | { status: "revoked" | "not_found" };

/**
 * Re-tests a stored restricted key. Only a refusal of the credential itself (or a key
 * the current encryption key cannot decrypt) marks it invalid; an outage leaves the
 * state as it was.
 */
export async function revalidateBillingConnection(
  input: Actor & { connectionId: string },
  dependencies: Partial<BillingConnectionDependencies> = {},
): Promise<RevalidateBillingOutcome> {
  const { adapters, now } = { ...DEFAULTS, ...dependencies };
  const credential = await readBillingCredential(input.workspaceId, input.connectionId, { includeInvalid: true });

  if (!credential) return { status: "not_found" };
  if (credential.state === "revoked") return { status: "revoked" };

  const meta = { provider: credential.provider };

  if (credential.state !== "usable") {
    await recordBillingValidation(input.workspaceId, credential.id, {
      ok: false,
      errorCode: "UNREADABLE",
      at: now(),
    });
    await audit(input, "billing_connection.validate", "FAILED", credential.id, { ...meta, error: "UNREADABLE" });
    return { status: "invalid", code: "UNREADABLE" };
  }

  try {
    const auth = await adapters[credential.provider].testAuth({
      token: credential.token,
      instanceUrl: credential.instanceUrl,
    });
    await recordBillingValidation(input.workspaceId, credential.id, {
      ok: true,
      accountLabel: auth.accountLabel,
      grantedScopes: auth.grantedScopes,
      live: auth.live,
      at: now(),
    });
    await audit(input, "billing_connection.validate", "SUCCESS", credential.id, meta);
    return { status: "valid" };
  } catch (error) {
    const code = safeCode(error);
    await audit(input, "billing_connection.validate", "FAILED", credential.id, { ...meta, error: code });

    if (!CREDENTIAL_REFUSED.has(code)) return { status: "unavailable", code };
    await recordBillingValidation(input.workspaceId, credential.id, { ok: false, errorCode: code, at: now() });
    return { status: "invalid", code };
  }
}

export type RevokeBillingOutcome = { status: "revoked" | "not_found" };

/**
 * Destroys the stored key. Fails closed: a database error is audited and thrown, so the
 * interface never reports a revocation that did not happen.
 */
export async function revokeBillingConnection(
  input: Actor & { connectionId: string },
  dependencies: Partial<BillingConnectionDependencies> = {},
): Promise<RevokeBillingOutcome> {
  const { now } = { ...DEFAULTS, ...dependencies };

  try {
    const revoked = await revokeBillingCredential(input.workspaceId, input.connectionId, now());
    if (!revoked) return { status: "not_found" };
  } catch (error) {
    await audit(input, "billing_connection.revoke", "FAILED", input.connectionId, { error: "INTERNAL" });
    throw error;
  }

  await audit(input, "billing_connection.revoke", "SUCCESS", input.connectionId, {});
  return { status: "revoked" };
}
