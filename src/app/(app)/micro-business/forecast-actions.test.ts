import { beforeEach, describe, expect, it, vi } from "vitest";

const requireModuleMock = vi.fn();
const revalidatePathMock = vi.fn();
const recordAuditEventSafelyMock = vi.fn();
const createProjectEstimateMock = vi.fn();
const createProjectForecastOverrideMock = vi.fn();
const revokeProjectForecastOverrideMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditEventSafelyMock(...args),
}));
vi.mock("@/modules/profitability/forecast.repository", () => ({
  createProjectEstimate: (...args: unknown[]) => createProjectEstimateMock(...args),
  createProjectForecastOverride: (...args: unknown[]) => createProjectForecastOverrideMock(...args),
  revokeProjectForecastOverride: (...args: unknown[]) => revokeProjectForecastOverrideMock(...args),
}));

const {
  revokeProjectForecastOverrideAction,
  saveProjectEstimateAction,
  saveProjectForecastOverrideAction,
} = await import("./forecast-actions");

/** Fictitious session; the workspace always comes from it, never from the request. */
function sessionAs(role: string) {
  return {
    id: "user-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-user-1",
      name: "Entreprise",
      kind: "COMPANY",
      role,
      modules: ["micro-business"],
    },
  };
}

const payload = {
  projectId: "P1",
  currency: "EUR",
  amount: "1 200,50",
  rationale: "Solde du devis",
  recordedOn: "2026-06-30",
};

beforeEach(() => {
  vi.clearAllMocks();
  requireModuleMock.mockResolvedValue(sessionAs("OWNER"));
  createProjectEstimateMock.mockResolvedValue({ id: "est-1" });
  createProjectForecastOverrideMock.mockResolvedValue({ id: "ovr-1" });
  revokeProjectForecastOverrideMock.mockResolvedValue(true);
});

describe("saveProjectEstimateAction", () => {
  it("records the estimate with its actor and audits identifiers only", async () => {
    const result = await saveProjectEstimateAction(payload);

    expect(result.status).toBe("ok");
    const saved = createProjectEstimateMock.mock.calls[0][0];
    expect(saved).toMatchObject({
      workspaceId: "ws-user-1",
      projectId: "P1",
      currency: "EUR",
      rationale: "Solde du devis",
      createdBy: "user-1",
    });
    expect(saved.amount.toFixed(2)).toBe("1200.50");
    expect(saved.recordedOn.toISOString().slice(0, 10)).toBe("2026-06-30");

    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "project_estimate.record",
        entityType: "PROJECT_ESTIMATE",
        entityId: "est-1",
        metadata: { projectId: "P1", currency: "EUR", recordedOn: "2026-06-30" },
      }),
    );
    expect(recordAuditEventSafelyMock.mock.calls[0][0].metadata).not.toHaveProperty("rationale");
    expect(recordAuditEventSafelyMock.mock.calls[0][0].metadata).not.toHaveProperty("amount");
    expect(revalidatePathMock).toHaveBeenCalledWith("/micro-business/forecast");
  });

  it("refuses an admin without read-internal-rates before parsing or querying", async () => {
    requireModuleMock.mockResolvedValue(sessionAs("ADMIN"));

    const result = await saveProjectEstimateAction(payload);

    expect(result.status).toBe("error");
    expect(createProjectEstimateMock).not.toHaveBeenCalled();
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses a member who may not manage business records", async () => {
    requireModuleMock.mockResolvedValue(sessionAs("MEMBER"));

    const result = await saveProjectEstimateAction(payload);

    expect(result.status).toBe("error");
    expect(createProjectEstimateMock).not.toHaveBeenCalled();
  });

  it("refuses a missing rationale and a negative amount before the repository", async () => {
    const noRationale = await saveProjectEstimateAction({ ...payload, rationale: "  " });
    expect(noRationale.status).toBe("invalid");

    const negative = await saveProjectEstimateAction({ ...payload, amount: "-5,00" });
    expect(negative.status).toBe("invalid");
    expect(createProjectEstimateMock).not.toHaveBeenCalled();
  });

  it("refuses a foreign project and writes no audit entry", async () => {
    createProjectEstimateMock.mockResolvedValue(null);

    const result = await saveProjectEstimateAction(payload);

    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.message).toContain("introuvable");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });
});

describe("saveProjectForecastOverrideAction", () => {
  it("records the override for the owner and audits it", async () => {
    const result = await saveProjectForecastOverrideAction(payload);

    expect(result.status).toBe("ok");
    expect(createProjectForecastOverrideMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-user-1", projectId: "P1", createdBy: "user-1" }),
    );
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "project_forecast.override",
        entityType: "PROJECT_FORECAST_OVERRIDE",
        entityId: "ovr-1",
      }),
    );
  });

  it("refuses an admin and a foreign project", async () => {
    requireModuleMock.mockResolvedValue(sessionAs("ADMIN"));
    expect((await saveProjectForecastOverrideAction(payload)).status).toBe("error");

    requireModuleMock.mockResolvedValue(sessionAs("OWNER"));
    createProjectForecastOverrideMock.mockResolvedValue(null);
    expect((await saveProjectForecastOverrideAction(payload)).status).toBe("invalid");
  });
});

describe("revokeProjectForecastOverrideAction", () => {
  it("revokes the override with its actor and audits it", async () => {
    const result = await revokeProjectForecastOverrideAction({ id: "ovr-1" });

    expect(result.status).toBe("ok");
    expect(revokeProjectForecastOverrideMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-user-1", id: "ovr-1", revokedBy: "user-1" }),
    );
    expect(revokeProjectForecastOverrideMock.mock.calls[0][0].revokedAt).toBeInstanceOf(Date);
    expect(recordAuditEventSafelyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "project_forecast.override_revoke",
        entityType: "PROJECT_FORECAST_OVERRIDE",
        entityId: "ovr-1",
      }),
    );
  });

  it("refuses an unknown or already revoked override without an audit entry", async () => {
    revokeProjectForecastOverrideMock.mockResolvedValue(false);

    const result = await revokeProjectForecastOverrideAction({ id: "ovr-foreign" });

    expect(result.status).toBe("invalid");
    expect(recordAuditEventSafelyMock).not.toHaveBeenCalled();
  });

  it("refuses a missing identifier and a non-owner", async () => {
    expect((await revokeProjectForecastOverrideAction({})).status).toBe("invalid");

    requireModuleMock.mockResolvedValue(sessionAs("ADMIN"));
    expect((await revokeProjectForecastOverrideAction({ id: "ovr-1" })).status).toBe("error");
    expect(revokeProjectForecastOverrideMock).not.toHaveBeenCalled();
  });
});
