import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "@/modules/integrations/adapter";

/**
 * Billing-provider credential flows (M16-02): validation before saving, rotation that
 * fails closed, re-test, revocation, and redaction of the key from every outcome, error
 * and audit entry. Repository and audit are faked; the key is fictitious.
 */

const repository = {
  saveBillingCredential: vi.fn(),
  recordBillingValidation: vi.fn(),
  revokeBillingCredential: vi.fn(),
  readBillingCredential: vi.fn(),
};
vi.mock("./billing-connections.repository", () => repository);

const auditMock = vi.fn(async (entry: unknown) => {
  void entry;
});
vi.mock("@/modules/audit/repository", () => ({ recordAuditEventSafely: auditMock }));

const {
  billingConnectionInputSchema,
  connectBillingProvider,
  describeBillingValidationError,
  revalidateBillingConnection,
  revokeBillingConnection,
} = await import("./billing-connections");

const SECRET = "rk_test_fictitious_stripe-restricted-secret";
const AT = new Date("2026-12-14T10:00:00Z");
const actor = { workspaceId: "ws-1", actorId: "user-1" };

function adapters(
  testAuth: (request: { token: string; instanceUrl: string }) => Promise<{
    accountLabel: string;
    grantedScopes: string[] | null;
    live: boolean;
  }>,
) {
  const auth = { testAuth: vi.fn(testAuth) };
  return { auth, deps: { adapters: { STRIPE: auth }, now: () => AT } };
}

const accepted = () =>
  adapters(async () => ({ accountLabel: "Studio Fictif", grantedScopes: null, live: false }));
const refused = (code: "UNAUTHORIZED" | "FORBIDDEN" | "RATE_LIMITED") =>
  adapters(async () => {
    throw new ProviderError(code, "Refus.");
  });

/** The key must not appear in anything that leaves the flow. */
function expectNoSecret(...values: unknown[]) {
  const serialized = JSON.stringify([values, auditMock.mock.calls, repository.recordBillingValidation.mock.calls]);
  expect(serialized).not.toContain(SECRET);
}

beforeEach(() => {
  vi.clearAllMocks();
  repository.saveBillingCredential.mockResolvedValue({ id: "conn-1", rotated: false });
  repository.recordBillingValidation.mockResolvedValue(true);
  repository.revokeBillingCredential.mockResolvedValue(true);
});

describe("connectBillingProvider", () => {
  it("tests the key with Stripe, then stores it and audits the connection", async () => {
    const { auth, deps } = accepted();
    const outcome = await connectBillingProvider({ ...actor, provider: "STRIPE", secret: SECRET }, deps);

    expect(auth.testAuth).toHaveBeenCalledWith({ token: SECRET, instanceUrl: "" });
    expect(repository.saveBillingCredential).toHaveBeenCalledWith(
      "ws-1",
      expect.objectContaining({ provider: "STRIPE", token: SECRET, live: false, validatedAt: AT }),
    );
    expect(outcome).toEqual({ status: "connected", connectionId: "conn-1" });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing_connection.connect", outcome: "SUCCESS", entityId: "conn-1" }),
    );
    expectNoSecret(outcome);
  });

  it("audits a replacement of an existing key as a rotation", async () => {
    repository.saveBillingCredential.mockResolvedValue({ id: "conn-1", rotated: true });
    const outcome = await connectBillingProvider({ ...actor, provider: "STRIPE", secret: SECRET }, accepted().deps);

    expect(outcome.status).toBe("rotated");
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing_connection.rotate", outcome: "SUCCESS" }),
    );
  });

  it("stores nothing when Stripe refuses the key: a failed rotation keeps the old one", async () => {
    const outcome = await connectBillingProvider({ ...actor, provider: "STRIPE", secret: SECRET }, refused("FORBIDDEN").deps);

    expect(outcome).toEqual({ status: "rejected", code: "FORBIDDEN" });
    expect(repository.saveBillingCredential).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "billing_connection.connect",
        outcome: "FAILED",
        metadata: expect.objectContaining({ error: "FORBIDDEN" }),
      }),
    );
    expectNoSecret(outcome);
  });

  it("validates the form and never echoes the key", () => {
    expect(billingConnectionInputSchema.safeParse({ provider: "STRIPE", secret: SECRET }).success).toBe(true);
    expect(billingConnectionInputSchema.safeParse({ provider: "PAYPAL", secret: SECRET }).success).toBe(false);
    expect(billingConnectionInputSchema.safeParse({ provider: "STRIPE", secret: "short" }).success).toBe(false);
    const spaced = billingConnectionInputSchema.safeParse({ provider: "STRIPE", secret: "rk_test with space" });
    expect(spaced.success).toBe(false);
    expect(JSON.stringify(spaced)).not.toContain("rk_test with space");
  });
});

describe("revalidateBillingConnection", () => {
  const usable = (overrides: Record<string, unknown> = {}) => ({
    state: "usable" as const,
    id: "conn-1",
    provider: "STRIPE" as const,
    instanceUrl: "",
    token: SECRET,
    live: false,
    ...overrides,
  });

  it("re-tests a stored key and marks it valid with the refreshed label", async () => {
    repository.readBillingCredential.mockResolvedValue(usable());
    const { auth, deps } = accepted();

    const outcome = await revalidateBillingConnection({ ...actor, connectionId: "conn-1" }, deps);
    expect(outcome).toEqual({ status: "valid" });
    expect(auth.testAuth).toHaveBeenCalledWith({ token: SECRET, instanceUrl: "" });
    expect(repository.recordBillingValidation).toHaveBeenCalledWith(
      "ws-1",
      "conn-1",
      expect.objectContaining({ ok: true, at: AT }),
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing_connection.validate", outcome: "SUCCESS" }),
    );
  });

  it("marks a refused key invalid, but leaves it unchanged on an outage", async () => {
    repository.readBillingCredential.mockResolvedValue(usable());

    const refusedOutcome = await revalidateBillingConnection(
      { ...actor, connectionId: "conn-1" },
      refused("UNAUTHORIZED").deps,
    );
    expect(refusedOutcome).toEqual({ status: "invalid", code: "UNAUTHORIZED" });
    expect(repository.recordBillingValidation).toHaveBeenCalledWith(
      "ws-1",
      "conn-1",
      expect.objectContaining({ ok: false, errorCode: "UNAUTHORIZED" }),
    );

    repository.recordBillingValidation.mockClear();
    const unavailable = await revalidateBillingConnection(
      { ...actor, connectionId: "conn-1" },
      refused("RATE_LIMITED").deps,
    );
    expect(unavailable).toEqual({ status: "unavailable", code: "RATE_LIMITED" });
    expect(repository.recordBillingValidation).not.toHaveBeenCalled();
  });

  it("reports missing, revoked and unreadable credentials without calling the provider", async () => {
    repository.readBillingCredential.mockResolvedValueOnce(null);
    expect(await revalidateBillingConnection({ ...actor, connectionId: "missing" })).toEqual({ status: "not_found" });

    repository.readBillingCredential.mockResolvedValueOnce({ state: "revoked", id: "conn-1", provider: "STRIPE" });
    expect(await revalidateBillingConnection({ ...actor, connectionId: "conn-1" })).toEqual({ status: "revoked" });

    repository.readBillingCredential.mockResolvedValueOnce({ state: "unreadable", id: "conn-1", provider: "STRIPE" });
    const { auth, deps } = accepted();
    expect(await revalidateBillingConnection({ ...actor, connectionId: "conn-1" }, deps)).toEqual({
      status: "invalid",
      code: "UNREADABLE",
    });
    expect(auth.testAuth).not.toHaveBeenCalled();
    expect(repository.recordBillingValidation).toHaveBeenCalledWith(
      "ws-1",
      "conn-1",
      expect.objectContaining({ ok: false, errorCode: "UNREADABLE" }),
    );
  });
});

describe("revokeBillingConnection", () => {
  it("destroys the stored key, audits it and never returns the secret", async () => {
    const outcome = await revokeBillingConnection({ ...actor, connectionId: "conn-1" }, { now: () => AT });

    expect(outcome).toEqual({ status: "revoked" });
    expect(repository.revokeBillingCredential).toHaveBeenCalledWith("ws-1", "conn-1", AT);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing_connection.revoke", outcome: "SUCCESS" }),
    );
    expectNoSecret(outcome);
  });

  it("returns not_found for an unknown connection", async () => {
    repository.revokeBillingCredential.mockResolvedValue(false);
    expect(await revokeBillingConnection({ ...actor, connectionId: "missing" })).toEqual({ status: "not_found" });
  });

  it("fails closed when revocation throws: audited and rethrown", async () => {
    repository.revokeBillingCredential.mockRejectedValue(new Error("db down"));
    await expect(revokeBillingConnection({ ...actor, connectionId: "conn-1" })).rejects.toThrow("db down");
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "billing_connection.revoke", outcome: "FAILED" }),
    );
  });
});

describe("describeBillingValidationError", () => {
  it("maps known codes to factual French copy and returns null for no code", () => {
    expect(describeBillingValidationError(null)).toBeNull();
    expect(describeBillingValidationError("UNAUTHORIZED")).toContain("Stripe");
    expect(describeBillingValidationError("SOMETHING_ELSE")).toBe(
      "Stripe a répondu de façon inattendue.",
    );
  });
});
