import { describe, expect, it } from "vitest";
import {
  AI_VALIDATION_STALE_HOURS,
  BANK_STALE_HOURS,
  CONNECTOR_STATE_LABELS,
  CONNECTOR_STATES,
  aiConnectorState,
  bankConnectorState,
  describeAiConnection,
  describeBankConnection,
  describeIntegration,
  integrationConnectorState,
  safeConnectorError,
  type AiObservation,
  type BankConnectionObservation,
  type IntegrationObservation,
} from "./connectors";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const HOUR_MS = 3_600_000;
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS);

function integrationObservation(
  overrides: Partial<IntegrationObservation> = {},
): IntegrationObservation {
  return {
    id: "conn-1",
    provider: "GITHUB",
    label: "GitHub",
    detail: "github.com",
    requiredScopes: ["repo:read", "actions:read"],
    permissions: [],
    status: "CONNECTED",
    hasStoredToken: true,
    lastSyncedAt: hoursAgo(1),
    lastSyncError: null,
    latestRun: {
      status: "SUCCESS",
      startedAt: hoursAgo(1),
      finishedAt: hoursAgo(0.9),
      errorSummary: null,
    },
    cache: { entries: 0, lastCheckedAt: null },
    quota: null,
    ...overrides,
  };
}

function aiObservation(overrides: Partial<AiObservation> = {}): AiObservation {
  return {
    id: "ai-1",
    label: "Anthropic",
    detail: "Organisation fictive",
    requiredScopes: ["admin:read"],
    grantedScopes: null,
    status: "VALID",
    lastValidatedAt: hoursAgo(1),
    lastValidationError: null,
    revokedAt: null,
    ...overrides,
  };
}

function bankObservation(
  overrides: Partial<BankConnectionObservation> = {},
): BankConnectionObservation {
  return {
    id: "bank-1",
    bankName: "Banque Fictive",
    status: "CONNECTED",
    authorisationExpiresAt: new Date("2027-01-15T00:00:00.000Z"),
    lastSyncedAt: hoursAgo(1),
    lastSyncError: null,
    lastAttemptAt: hoursAgo(1),
    syncAttemptDate: null,
    syncAttemptsCount: 0,
    ...overrides,
  };
}

describe("connector states", () => {
  it("labels and colours every state", () => {
    for (const state of CONNECTOR_STATES) {
      expect(CONNECTOR_STATE_LABELS[state]).toBeTruthy();
    }
    expect(CONNECTOR_STATES).toContain("NEVER_SYNCED");
    expect(CONNECTOR_STATES).toContain("STALE");
    expect(CONNECTOR_STATES).toContain("FAILED");
    expect(CONNECTOR_STATES).toContain("RATE_LIMITED");
  });

  it("maps an integration from never synced to fresh, stale, partial, failed and rate-limited", () => {
    expect(integrationConnectorState(integrationObservation(), NOW)).toBe("OK");

    expect(
      integrationConnectorState(
        integrationObservation({ lastSyncedAt: null, latestRun: null }),
        NOW,
      ),
    ).toBe("NEVER_SYNCED");

    expect(
      integrationConnectorState(
        integrationObservation({ lastSyncedAt: hoursAgo(25), latestRun: null }),
        NOW,
      ),
    ).toBe("STALE");

    expect(
      integrationConnectorState(
        integrationObservation({
          latestRun: {
            status: "PARTIAL",
            startedAt: hoursAgo(1),
            finishedAt: hoursAgo(1),
            errorSummary: null,
          },
        }),
        NOW,
      ),
    ).toBe("PARTIAL");

    expect(
      integrationConnectorState(
        integrationObservation({
          status: "ERROR",
          lastSyncError: "UNAUTHORIZED",
          latestRun: {
            status: "FAILED",
            startedAt: hoursAgo(1),
            finishedAt: hoursAgo(1),
            errorSummary: "UNAUTHORIZED (HTTP 401)",
          },
        }),
        NOW,
      ),
    ).toBe("FAILED");

    expect(
      integrationConnectorState(
        integrationObservation({
          status: "ERROR",
          lastSyncError: "RATE_LIMITED (HTTP 429)",
          latestRun: {
            status: "FAILED",
            startedAt: hoursAgo(1),
            finishedAt: hoursAgo(1),
            errorSummary: "RATE_LIMITED (HTTP 429)",
          },
        }),
        NOW,
      ),
    ).toBe("RATE_LIMITED");

    expect(
      integrationConnectorState(
        integrationObservation({ status: "NOT_CONNECTED", hasStoredToken: false }),
        NOW,
      ),
    ).toBe("NOT_CONNECTED");
    expect(
      integrationConnectorState(integrationObservation({ hasStoredToken: false }), NOW),
    ).toBe("NOT_CONNECTED");
  });

  it("maps an AI connection: valid, stale validation, invalid, rate-limited, revoked", () => {
    expect(aiConnectorState(aiObservation(), NOW)).toBe("OK");

    expect(
      aiConnectorState(
        aiObservation({ lastValidatedAt: hoursAgo(AI_VALIDATION_STALE_HOURS + 1) }),
        NOW,
      ),
    ).toBe("STALE");

    expect(
      aiConnectorState(
        aiObservation({ status: "INVALID", lastValidationError: "UNAUTHORIZED" }),
        NOW,
      ),
    ).toBe("FAILED");

    expect(
      aiConnectorState(
        aiObservation({ status: "INVALID", lastValidationError: "RATE_LIMITED" }),
        NOW,
      ),
    ).toBe("RATE_LIMITED");

    expect(
      aiConnectorState(
        aiObservation({ status: "REVOKED", revokedAt: hoursAgo(2), lastValidatedAt: null }),
        NOW,
      ),
    ).toBe("REVOKED");

    expect(aiConnectorState(aiObservation({ lastValidatedAt: null }), NOW)).toBe("NEVER_SYNCED");
  });

  it("maps a bank connection: configuration, lifecycle, freshness, quota and errors", () => {
    expect(bankConnectorState(bankObservation(), false, NOW)).toBe("NOT_CONFIGURED");
    expect(bankConnectorState(bankObservation(), true, NOW)).toBe("OK");
    expect(bankConnectorState(bankObservation({ status: "PENDING" }), true, NOW)).toBe("PENDING");
    expect(bankConnectorState(bankObservation({ status: "DISCONNECTED" }), true, NOW)).toBe(
      "DISCONNECTED",
    );
    expect(bankConnectorState(bankObservation({ status: "REAUTH_REQUIRED" }), true, NOW)).toBe(
      "REAUTH_REQUIRED",
    );
    expect(
      bankConnectorState(bankObservation({ lastSyncedAt: null, lastAttemptAt: null }), true, NOW),
    ).toBe("NEVER_SYNCED");
    expect(
      bankConnectorState(
        bankObservation({ lastSyncedAt: hoursAgo(BANK_STALE_HOURS + 1) }),
        true,
        NOW,
      ),
    ).toBe("STALE");
    expect(
      bankConnectorState(
        bankObservation({ lastSyncedAt: hoursAgo(BANK_STALE_HOURS - 1) }),
        true,
        NOW,
      ),
    ).toBe("OK");
    expect(
      bankConnectorState(
        bankObservation({ lastSyncError: "RATE_LIMITED", lastSyncedAt: null }),
        true,
        NOW,
      ),
    ).toBe("RATE_LIMITED");
    expect(
      bankConnectorState(bankObservation({ lastSyncError: "UNAUTHORIZED" }), true, NOW),
    ).toBe("FAILED");
    expect(
      bankConnectorState(bankObservation({ lastSyncError: "PARTIAL" }), true, NOW),
    ).toBe("PARTIAL");
    expect(
      bankConnectorState(
        bankObservation({
          syncAttemptDate: new Date("2026-12-19T00:00:00.000Z"),
          syncAttemptsCount: 4,
        }),
        true,
        NOW,
      ),
    ).toBe("RATE_LIMITED");
    expect(
      bankConnectorState(
        bankObservation({
          syncAttemptDate: new Date("2026-12-18T00:00:00.000Z"),
          syncAttemptsCount: 4,
        }),
        true,
        NOW,
      ),
    ).toBe("OK");
  });
});

describe("safeConnectorError", () => {
  it("maps allowlisted safe codes to fixed French sentences", () => {
    expect(safeConnectorError(null)).toBeNull();
    expect(safeConnectorError("  ")).toBeNull();
    expect(safeConnectorError("RATE_LIMITED (HTTP 429)")).toEqual({
      code: "RATE_LIMITED",
      message: expect.stringContaining("HTTP 429"),
    });
    expect(safeConnectorError("UNAUTHORIZED")).toEqual({
      code: "UNAUTHORIZED",
      message: expect.stringContaining("refusé"),
    });
    expect(safeConnectorError("DAILY_LIMIT")).toEqual({
      code: "DAILY_LIMIT",
      message: expect.stringContaining("quatre"),
    });
  });

  it("never echoes a raw payload, an unknown code or a credential", () => {
    const secret = "sk-ant-FICTITIOUS-SECRET-0123456789";
    const inputs = [
      secret,
      `UNAUTHORIZED ${secret}`,
      `{"error":"invalid_token","token":"${secret}"}`,
      "ghp_FICTITIOUSTOKEN0123456789abcdef",
      "MYSTERY_CODE",
    ];

    for (const input of inputs) {
      const result = safeConnectorError(input);
      expect(result).not.toBeNull();
      const serialised = JSON.stringify(result);
      expect(serialised).not.toContain(secret);
      expect(serialised).not.toContain("FICTITIOUSTOKEN");
      expect(serialised).not.toContain("MYSTERY_CODE");
      expect(serialised).not.toContain("invalid_token");
    }

    expect(safeConnectorError(secret)).toEqual({
      code: null,
      message: "Erreur fournisseur (code non reconnu).",
    });
    expect(safeConnectorError("MYSTERY_CODE")).toEqual({
      code: "UNKNOWN",
      message: "Erreur fournisseur (code non répertorié).",
    });
  });
});

describe("connector descriptions", () => {
  it("describes an integration with safe permissions, quota, cache position and freshness", () => {
    const described = describeIntegration(
      integrationObservation({
        permissions: ["repo:read"],
        cache: { entries: 2, lastCheckedAt: hoursAgo(1) },
        quota: {
          kind: "ACTIONS",
          state: "OK",
          periodStart: new Date("2026-12-01T00:00:00.000Z"),
          periodEnd: new Date("2027-01-01T00:00:00.000Z"),
          totalMinutesUsed: "420.00",
          includedMinutes: "2000.00",
          paidMinutesUsed: "10.00",
          spendingLimitMinutes: "3000.00",
          currency: "USD",
        },
      }),
      NOW,
    );

    expect(described.connectorType).toBe("INTEGRATION");
    expect(described.state).toBe("OK");
    expect(described.stateLabel).toBe("À jour");
    expect(described.permissions).toContain("Accordées : repo:read");
    expect(described.permissions).toContain("repo:read, actions:read");
    expect(described.quota).toContain("Actions GitHub");
    expect(described.quota).toContain("420.00");
    expect(described.quota).toContain("plafond 3000.00 min");
    expect(described.position).toContain("2 ressource(s) en cache conditionnel");
    expect(described.freshness).toContain("Dernière réussite");
    expect(described.retryable).toBe(true);
    expect(described.reconnectHref).toBe("/integrations");
  });

  it("reports missing integration permissions, absent quota and an empty cache honestly", () => {
    const described = describeIntegration(integrationObservation(), NOW);

    expect(described.permissions).toContain("Non communiquées");
    expect(described.permissions).toContain("repo:read, actions:read");
    expect(described.quota).toBe("Aucun quota lu pour cette connexion.");
    expect(described.position).toContain("relit depuis le début");
  });

  it("formats GitLab compute quota and an unauthorised GitHub billing state", () => {
    const gitlab = describeIntegration(
      integrationObservation({
        provider: "GITLAB",
        label: "GitLab",
        quota: {
          kind: "COMPUTE",
          state: "OK",
          periodStart: new Date("2026-12-01T00:00:00.000Z"),
          periodEnd: new Date("2027-01-01T00:00:00.000Z"),
          minutesUsed: "45.00",
          purchasedMinutes: "400.00",
          currency: "USD",
        },
      }),
      NOW,
    );
    expect(gitlab.quota).toContain("Compute GitLab");
    expect(gitlab.quota).toContain("45.00");
    expect(gitlab.quota).toContain("400.00");

    const notAuthorised = describeIntegration(
      integrationObservation({
        quota: {
          kind: "ACTIONS",
          state: "NOT_AUTHORISED",
          periodStart: new Date("2026-12-01T00:00:00.000Z"),
          periodEnd: new Date("2027-01-01T00:00:00.000Z"),
          totalMinutesUsed: null,
          includedMinutes: null,
          paidMinutesUsed: null,
          spendingLimitMinutes: null,
          currency: "USD",
        },
      }),
      NOW,
    );
    expect(notAuthorised.quota).toContain("non autorisé");
  });

  it("redacts a secret stored in an integration error and keeps the state distinguishable", () => {
    const secret = "ghp_FICTITIOUSTOKEN0123456789abcdef";
    const described = describeIntegration(
      integrationObservation({
        status: "ERROR",
        lastSyncError: `RATE_LIMITED ${secret}`,
        latestRun: null,
      }),
      NOW,
    );

    expect(described.state).toBe("FAILED");
    expect(described.error).toBe("Erreur fournisseur (code non reconnu).");
    expect(JSON.stringify(described)).not.toContain(secret);
    expect(JSON.stringify(described)).not.toContain("FICTITIOUSTOKEN");
  });

  it("describes AI permissions when reported, empty or unknown", () => {
    expect(describeAiConnection(aiObservation({ grantedScopes: null }), NOW).permissions).toContain(
      "Non communiquées",
    );
    expect(describeAiConnection(aiObservation({ grantedScopes: [] }), NOW).permissions).toContain(
      "Aucune permission rapportée",
    );
    expect(
      describeAiConnection(aiObservation({ grantedScopes: ["admin:read"] }), NOW).permissions,
    ).toContain("Accordées : admin:read");

    const described = describeAiConnection(aiObservation(), NOW);
    expect(described.quota).toContain("Non suivi");
    expect(described.position).toContain("Non suivi");
    expect(described.reconnectHref).toBe("/ai-costs/connections");
  });

  it("describes bank consent, quota, position and rate limit", () => {
    const described = describeBankConnection(
      bankObservation({
        syncAttemptDate: new Date("2026-12-19T00:00:00.000Z"),
        syncAttemptsCount: 2,
        lastAttemptAt: hoursAgo(0.01),
      }),
      true,
      NOW,
    );

    expect(described.permissions).toContain("Lecture seule (AIS)");
    expect(described.permissions).toContain("Consentement valable jusqu'au 15/01/2027");
    expect(described.quota).toBe("Mises à jour bancaires : 2/4 aujourd'hui.");
    expect(described.position).toContain("Fenêtre relue depuis le");
    expect(described.position).toContain("dernière réussite moins 7 jours");
    expect(described.rateLimit).toContain("Relance manuelle en attente");
    expect(described.freshness).toContain("Dernière réussite");
    expect(described.reconnectHref).toBe("/budget/bank");
    expect(described.retryable).toBe(true);
  });

  it("shows an expired consent and the reauthorise label after a bank refusal", () => {
    const described = describeBankConnection(
      bankObservation({
        status: "REAUTH_REQUIRED",
        authorisationExpiresAt: new Date("2026-12-01T00:00:00.000Z"),
        lastSyncError: "REAUTH_REQUIRED",
      }),
      true,
      NOW,
    );

    expect(described.state).toBe("REAUTH_REQUIRED");
    expect(described.permissions).toContain("Consentement expiré le 01/12/2026");
    expect(described.reconnectLabel).toBe("Réautoriser");
    expect(described.retryable).toBe(false);
  });

  it("never exposes a bank error payload", () => {
    const secret = "FICTITIOUS-IBAN-FR0000000000000000000000000";
    const described = describeBankConnection(
      bankObservation({ status: "ERROR", lastSyncError: `HTTP ${secret}` }),
      true,
      NOW,
    );

    expect(described.state).toBe("FAILED");
    expect(JSON.stringify(described)).not.toContain(secret);
    expect(JSON.stringify(described)).not.toContain("FR000000");
  });
});
