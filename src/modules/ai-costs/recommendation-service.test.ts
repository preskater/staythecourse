import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecommendationDecisionRecord } from "@/modules/recommendations/domain";
import {
  buildAiSpendRecommendations,
  type AiSpendHistoryRow,
} from "./recommendations";
import type { AiSubscription } from "./subscriptions";

/**
 * Reading AI spend threshold recommendations (M17-02): decisions hide or re-open
 * proposals and accepted caps get their outcome recorded once the target month is
 * closed, never when the scope has no entry or the ledger read is truncated. Fictitious
 * data only.
 */
const historyMock = vi.fn();
const budgetsMock = vi.fn();
const scopeSpendMock = vi.fn();
const subscriptionsMock = vi.fn();
const decisionsMock = vi.fn();
const recordOutcomeMock = vi.fn();
const auditMock = vi.fn();

vi.mock("./repository", () => ({
  listAiRecommendationHistory: (...args: unknown[]) => historyMock(...args),
  listAiBudgets: (...args: unknown[]) => budgetsMock(...args),
  readAiScopeSpend: (...args: unknown[]) => scopeSpendMock(...args),
}));
vi.mock("./subscription.repository", () => ({
  listAiSubscriptions: (...args: unknown[]) => subscriptionsMock(...args),
}));
vi.mock("@/modules/recommendations/repository", () => ({
  listRecommendationDecisions: (...args: unknown[]) => decisionsMock(...args),
  recordRecommendationOutcome: (...args: unknown[]) => recordOutcomeMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));

const { readAiSpendRecommendations } = await import("./recommendation-service");

const VIEWER = { workspaceId: "ws-1", userId: "user-1" };
const SAMPLE_MONTHS = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"];

const HISTORY_ROWS: AiSpendHistoryRow[] = SAMPLE_MONTHS.map((monthKey) => ({
  periodStart: new Date(`${monthKey}-01T00:00:00.000Z`),
  amount: new Decimal("100"),
  currency: "EUR",
  sourceProvider: "openai",
  projectId: null,
  clientId: null,
  developerId: null,
  agentId: null,
  tags: [],
}));

const SUBSCRIPTION: Pick<
  AiSubscription,
  "provider" | "ownerId" | "currency" | "seats" | "seatPrice" | "frequency" | "startDate" | "cancelledOn"
> = {
  provider: "openai",
  ownerId: "dev-1",
  currency: "EUR",
  seats: 2,
  seatPrice: new Decimal("10"),
  frequency: "MONTHLY",
  startDate: new Date("2026-01-01T00:00:00.000Z"),
  cancelledOn: null,
};

const GENERATED = buildAiSpendRecommendations({
  target: { year: 2026, month: 11 },
  history: HISTORY_ROWS,
  budgets: [],
  subscriptions: [SUBSCRIPTION],
}).recommendations[0];

function decision(
  overrides: Partial<RecommendationDecisionRecord> = {},
): RecommendationDecisionRecord {
  return {
    id: "rec-1",
    userId: "user-1",
    kind: "AI_SPEND_THRESHOLD",
    subjectKey: GENERATED.subjectKey,
    periodKey: "2026-11",
    formulaVersion: 1,
    confidence: "HIGH",
    evidence: GENERATED.evidence,
    proposedAction: GENERATED.proposedAction,
    previousState: { createdBudgetId: "ai-budget-1" },
    status: "ACCEPTED",
    snoozedUntil: null,
    decidedAt: new Date("2026-11-10T10:00:00.000Z"),
    undoneAt: null,
    outcomeCode: null,
    outcomeEvidence: null,
    outcomeRecordedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  historyMock
    .mockReset()
    .mockResolvedValue({ rows: HISTORY_ROWS, truncated: false });
  budgetsMock.mockReset().mockResolvedValue([]);
  scopeSpendMock
    .mockReset()
    .mockResolvedValue({ total: new Decimal("150"), entryCount: 3 });
  subscriptionsMock.mockReset().mockResolvedValue([SUBSCRIPTION]);
  decisionsMock.mockReset().mockResolvedValue([]);
  recordOutcomeMock.mockReset().mockResolvedValue(true);
  auditMock.mockReset().mockResolvedValue(undefined);
});

describe("readAiSpendRecommendations lifecycle", () => {
  it("returns open proposals from metered history and scheduled subscriptions", async () => {
    const read = await readAiSpendRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-11-15T10:00:00.000Z"),
    );

    expect(read.truncated).toBe(false);
    expect(read.set?.recommendations).toHaveLength(1);
    expect(read.set?.recommendations[0].proposedAmount.toFixed(2)).toBe("120.00");
    expect(read.set?.accepted).toEqual([]);
  });

  it("hides a snoozed proposal until its deadline, then re-opens it", async () => {
    decisionsMock.mockResolvedValue([
      decision({
        status: "SNOOZED",
        snoozedUntil: new Date("2026-11-22T10:00:00.000Z"),
      }),
    ]);

    const before = await readAiSpendRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-11-15T10:00:00.000Z"),
    );
    expect(before.set?.recommendations).toEqual([]);

    const after = await readAiSpendRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-11-22T10:00:00.000Z"),
    );
    expect(after.set?.recommendations).toHaveLength(1);
  });

  it("returns no set on a truncated history read", async () => {
    historyMock.mockResolvedValue({ rows: [], truncated: true });

    const read = await readAiSpendRecommendations(VIEWER, "2026-11");

    expect(read).toEqual({ set: null, truncated: true });
  });
});

describe("accepted AI caps and outcomes", () => {
  it("records the closed month's outcome once and audits it", async () => {
    decisionsMock.mockResolvedValue([decision()]);

    const read = await readAiSpendRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-12-15T10:00:00.000Z"),
    );

    expect(read.set?.recommendations).toEqual([]);
    expect(read.set?.accepted).toHaveLength(1);
    expect(read.set?.accepted[0]).toMatchObject({
      id: "rec-1",
      appliedAmount: "120.00",
      confidence: "HIGH",
      outcome: {
        code: "EXCEEDED",
        evidence: {
          dimension: "workspace",
          dimensionValue: "",
          currency: "EUR",
          total: "150.00",
          cap: "120.00",
          difference: "30.00",
        },
      },
    });
    expect(scopeSpendMock).toHaveBeenCalledWith(
      "ws-1",
      { dimension: "workspace", dimensionValue: "", currency: "EUR" },
      {
        from: new Date("2026-11-01T00:00:00.000Z"),
        to: new Date("2026-12-01T00:00:00.000Z"),
      },
    );
    expect(recordOutcomeMock).toHaveBeenCalledWith(VIEWER, "rec-1", {
      code: "EXCEEDED",
      evidence: {
        dimension: "workspace",
        dimensionValue: "",
        currency: "EUR",
        total: "150.00",
        cap: "120.00",
        difference: "30.00",
      },
    });
    expect(auditMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      actorId: null,
      action: "recommendation.outcome",
      entityType: "RECOMMENDATION",
      entityId: "rec-1",
      outcome: "SUCCESS",
      metadata: { kind: "AI_SPEND_THRESHOLD", result: "EXCEEDED" },
    });
  });

  it("does not measure an outcome while the target month is still open", async () => {
    decisionsMock.mockResolvedValue([decision()]);

    const read = await readAiSpendRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-11-15T10:00:00.000Z"),
    );

    expect(scopeSpendMock).not.toHaveBeenCalled();
    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(read.set?.accepted[0].outcome).toBeNull();
  });

  it("leaves a closed scope with no entry unmeasured, never zero", async () => {
    decisionsMock.mockResolvedValue([decision()]);
    scopeSpendMock.mockResolvedValue({ total: new Decimal(0), entryCount: 0 });

    const read = await readAiSpendRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-12-15T10:00:00.000Z"),
    );

    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
    expect(read.set?.accepted[0].outcome).toBeNull();
  });

  it("returns a recorded outcome without measuring again", async () => {
    decisionsMock.mockResolvedValue([
      decision({
        outcomeCode: "WITHIN_CAP",
        outcomeEvidence: {
          dimension: "workspace",
          dimensionValue: "",
          currency: "EUR",
          total: "100.00",
          cap: "120.00",
          difference: "-20.00",
        },
        outcomeRecordedAt: new Date("2026-12-02T08:00:00.000Z"),
      }),
    ]);

    const read = await readAiSpendRecommendations(
      VIEWER,
      "2026-11",
      new Date("2026-12-15T10:00:00.000Z"),
    );

    expect(scopeSpendMock).not.toHaveBeenCalled();
    expect(recordOutcomeMock).not.toHaveBeenCalled();
    expect(read.set?.accepted[0].outcome?.code).toBe("WITHIN_CAP");
  });
});
