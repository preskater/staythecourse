import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildInterventionDraft,
  COMMERCIAL_INTERVENTION_KIND,
  type InterventionRecommendation,
} from "@/modules/micro-business/interventions";

/**
 * Commercial intervention actions (M17-05): permission gate (manager +
 * read-internal-rates), stale-value guard, draft creation on accept, dismiss/snooze
 * and strict undo, with code-only audit entries. Fictitious data only.
 */
const requireModuleMock = vi.fn();
const readInterventionsMock = vi.fn();
const applyDecisionMock = vi.fn();
const dismissDecisionMock = vi.fn();
const snoozeDecisionMock = vi.fn();
const undoDecisionMock = vi.fn();
const auditMock = vi.fn();
const revalidatePathMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({
  requireModule: (...args: unknown[]) => requireModuleMock(...args),
}));
vi.mock("@/modules/micro-business/intervention-service", () => ({
  readCommercialInterventions: (...args: unknown[]) => readInterventionsMock(...args),
}));
vi.mock("@/modules/micro-business/interventions.repository", () => ({
  applyCommercialInterventionDecision: (...args: unknown[]) => applyDecisionMock(...args),
  dismissCommercialInterventionDecision: (...args: unknown[]) => dismissDecisionMock(...args),
  snoozeCommercialInterventionDecision: (...args: unknown[]) => snoozeDecisionMock(...args),
  undoCommercialInterventionDecision: (...args: unknown[]) => undoDecisionMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePathMock(...args),
}));

const {
  applyInterventionRecommendationAction,
  dismissInterventionRecommendationAction,
  snoozeInterventionRecommendationAction,
  undoInterventionRecommendationAction,
} = await import("./intervention-actions");

const OWNER = { id: "owner-1", workspace: { id: "ws-1", role: "OWNER" } };

const RECOMMENDATION: InterventionRecommendation = {
  kind: COMMERCIAL_INTERVENTION_KIND,
  subjectKey: "SCOPE_REVIEW|p1|EUR",
  periodKey: "2026-12",
  formulaVersion: 1,
  confidence: "LOW",
  intervention: "SCOPE_REVIEW",
  projectId: "p1",
  clientId: "c1",
  currency: "EUR",
  proposedAction: {
    type: COMMERCIAL_INTERVENTION_KIND,
    intervention: "SCOPE_REVIEW",
    subjectId: "p1",
    currency: "EUR",
    observedValue: "15.0",
  },
  evidence: {
    type: "SCOPE_REVIEW",
    formulaVersion: 1,
    window: { from: "2026-09-17", to: "2026-12-15", days: 90 },
    thresholds: { marginPercent: "20" },
    projectId: "p1",
    projectName: "Projet Alpha",
    currency: "EUR",
    revenue: "1000.00",
    directCost: "850.00",
    contributionMargin: "150.00",
    marginPercent: "15.0",
    revenueDocuments: 1,
    costEntries: 1,
  },
};

const VALID_APPLY = {
  subjectKey: RECOMMENDATION.subjectKey,
  observedValue: "15.0",
};

function viewWith(recommendation: InterventionRecommendation) {
  return {
    recommendations: [recommendation],
    accepted: [],
    window: { from: "2026-09-17", to: "2026-12-15", days: 90 },
    unavailable: {
      scope: false,
      billing: false,
      changeRequest: false,
      delivery: false,
      agentsDisabled: false,
    },
  };
}

beforeEach(() => {
  requireModuleMock.mockReset().mockResolvedValue(OWNER);
  readInterventionsMock.mockReset().mockResolvedValue(viewWith(RECOMMENDATION));
  applyDecisionMock.mockReset().mockResolvedValue({
    status: "ok",
    recommendationId: "rec-1",
    draftId: "draft-1",
  });
  dismissDecisionMock
    .mockReset()
    .mockResolvedValue({ status: "ok", recommendationId: "rec-1" });
  snoozeDecisionMock
    .mockReset()
    .mockResolvedValue({ status: "ok", recommendationId: "rec-1" });
  undoDecisionMock
    .mockReset()
    .mockResolvedValue({ status: "ok", deletedDraftId: "draft-1" });
  auditMock.mockReset().mockResolvedValue(undefined);
  revalidatePathMock.mockReset();
});

describe("access gate", () => {
  it("requires the micro-business write module and refuses an ADMIN without read-internal-rates", async () => {
    await applyInterventionRecommendationAction(VALID_APPLY);
    expect(requireModuleMock).toHaveBeenCalledWith("micro-business", "write");

    requireModuleMock.mockResolvedValue({
      id: "admin-1",
      workspace: { id: "ws-1", role: "ADMIN" },
    });
    applyDecisionMock.mockClear();
    readInterventionsMock.mockClear();
    const result = await applyInterventionRecommendationAction(VALID_APPLY);
    expect(result.status).toBe("error");
    expect(applyDecisionMock).not.toHaveBeenCalled();
    expect(readInterventionsMock).not.toHaveBeenCalled();
  });
});

describe("applyInterventionRecommendationAction", () => {
  it("refuses a stale displayed value", async () => {
    const result = await applyInterventionRecommendationAction({
      ...VALID_APPLY,
      observedValue: "10.0",
    });

    expect(result.status).toBe("invalid");
    expect(applyDecisionMock).not.toHaveBeenCalled();
  });

  it("creates a server-generated draft, audits codes only and revalidates", async () => {
    const result = await applyInterventionRecommendationAction(VALID_APPLY);
    const expectedDraft = buildInterventionDraft(RECOMMENDATION);

    expect(result).toEqual({
      status: "ok",
      message: "Décision enregistrée : un brouillon a été créé ; rien n'a été envoyé.",
    });
    expect(applyDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      {
        recommendation: RECOMMENDATION,
        draft: expectedDraft,
      },
    );
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "recommendation.accept",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "COMMERCIAL_INTERVENTION", confidence: "LOW", status: "ACCEPTED" },
    });
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "intervention_draft.create",
      entityType: "INTERVENTION_DRAFT",
      entityId: "draft-1",
      outcome: "SUCCESS",
      metadata: { kind: "NOTE" },
    });
    const auditPayload = JSON.stringify(auditMock.mock.calls);
    expect(auditPayload).not.toContain("Projet Alpha");
    expect(auditPayload).not.toContain("Contexte");
    expect(auditPayload).not.toContain("1000.00");
    expect(revalidatePathMock).toHaveBeenCalledWith("/micro-business/interventions");
    expect(revalidatePathMock).toHaveBeenCalledWith("/micro-business");
  });

  it("reports an already-decided recommendation", async () => {
    applyDecisionMock.mockResolvedValue({ status: "already" });

    const result = await applyInterventionRecommendationAction(VALID_APPLY);

    expect(result.status).toBe("invalid");
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("dismiss and snooze", () => {
  it("dismisses without creating a draft", async () => {
    const result = await dismissInterventionRecommendationAction({
      subjectKey: RECOMMENDATION.subjectKey,
    });

    expect(result.status).toBe("ok");
    expect(dismissDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      { recommendation: RECOMMENDATION },
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "recommendation.dismiss",
        metadata: {
          kind: "COMMERCIAL_INTERVENTION",
          confidence: "LOW",
          status: "DISMISSED",
        },
      }),
    );
    expect(revalidatePathMock).not.toHaveBeenCalledWith("/micro-business");
  });

  it("only accepts offered snooze durations and stores the deadline", async () => {
    const invalid = await snoozeInterventionRecommendationAction({
      subjectKey: RECOMMENDATION.subjectKey,
      days: 10,
    });
    expect(invalid.status).toBe("invalid");
    expect(snoozeDecisionMock).not.toHaveBeenCalled();

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
    try {
      await snoozeInterventionRecommendationAction({
        subjectKey: RECOMMENDATION.subjectKey,
        days: 7,
      });
      expect(snoozeDecisionMock).toHaveBeenCalledWith(
        { workspaceId: "ws-1", userId: "owner-1" },
        {
          recommendation: RECOMMENDATION,
          snoozedUntil: new Date("2026-12-22T10:00:00.000Z"),
        },
      );
      expect(auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "recommendation.snooze",
          metadata: {
            kind: "COMMERCIAL_INTERVENTION",
            confidence: "LOW",
            status: "SNOOZED",
            days: 7,
          },
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("undoInterventionRecommendationAction", () => {
  it("deletes the draft, audits both entries and re-opens the proposal", async () => {
    const result = await undoInterventionRecommendationAction({ id: "rec-1" });

    expect(result).toEqual({
      status: "ok",
      message:
        "Acceptation annulée : le brouillon a été supprimé et la recommandation est de nouveau ouverte.",
    });
    expect(undoDecisionMock).toHaveBeenCalledWith(
      { workspaceId: "ws-1", userId: "owner-1" },
      "rec-1",
    );
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "recommendation.undo",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "COMMERCIAL_INTERVENTION", status: "UNDONE" },
    });
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: "owner-1",
      action: "intervention_draft.delete",
      entityType: "INTERVENTION_DRAFT",
      entityId: "draft-1",
      outcome: "SUCCESS",
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/micro-business/interventions");
  });

  it("refuses when the draft changed or vanished, and reports unknown decisions", async () => {
    undoDecisionMock.mockResolvedValue({ status: "changed" });
    expect((await undoInterventionRecommendationAction({ id: "rec-1" })).status).toBe(
      "invalid",
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "recommendation.undo",
        outcome: "REFUSED",
        metadata: { kind: "COMMERCIAL_INTERVENTION", result: "CHANGED" },
      }),
    );

    auditMock.mockClear();
    undoDecisionMock.mockResolvedValue({ status: "not_found" });
    expect((await undoInterventionRecommendationAction({ id: "missing" })).status).toBe(
      "invalid",
    );
    undoDecisionMock.mockResolvedValue({ status: "not_accepted" });
    expect((await undoInterventionRecommendationAction({ id: "rec-1" })).status).toBe(
      "invalid",
    );
    expect(auditMock).not.toHaveBeenCalled();
  });
});
