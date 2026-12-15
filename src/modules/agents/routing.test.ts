import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  buildModelRoutingRecommendations,
  evaluateRoutingOutcome,
  hasComparableAcceptance,
  hasMeaningfulSaving,
  MODEL_ROUTING_KIND,
  parseModelRoutingAction,
  parseModelRoutingEvidence,
  parseRoutingOutcomeEvidence,
  type ModelRoutingEvidence,
  type RoutingRunInput,
} from "./routing";

/**
 * Model-routing detector (M17-03): deterministic thresholds, comparable outcomes and
 * sparse data. Fictitious data only.
 */

const CHEAP = { provider: "openai", model: "cheap" };
const EXPENSIVE = { provider: "anthropic", model: "expensive" };

function run(overrides: Partial<RoutingRunInput> = {}): RoutingRunInput {
  return {
    runId: "run-1",
    taskType: "IMPLEMENTATION",
    result: "SUCCEEDED",
    outcome: "ACCEPTED",
    createdAt: new Date("2026-11-10T10:00:00.000Z"),
    provider: EXPENSIVE.provider,
    model: EXPENSIVE.model,
    agentId: "agent-1",
    agentName: "Agent",
    version: 1,
    costs: [{ amount: "10.00", currency: "EUR" }],
    ...overrides,
  };
}

function makeRuns(
  count: number,
  options: {
    provider: string;
    model: string;
    accepted?: number;
    cost?: string;
    currency?: string;
    taskType?: RoutingRunInput["taskType"];
    agentName?: string;
    version?: number;
    createdAt?: Date;
  },
): RoutingRunInput[] {
  return Array.from({ length: count }, (_, index) =>
    run({
      runId: `${options.model}-${index}`,
      provider: options.provider,
      model: options.model,
      outcome: index < (options.accepted ?? count) ? "ACCEPTED" : "REJECTED",
      costs: [{ amount: options.cost ?? "10.00", currency: options.currency ?? "EUR" }],
      taskType: options.taskType ?? "IMPLEMENTATION",
      agentName: options.agentName ?? "Agent",
      version: options.version ?? 1,
      createdAt: options.createdAt ?? new Date("2026-11-10T10:00:00.000Z"),
    }),
  );
}

function build(runs: RoutingRunInput[], decidedKeys?: ReadonlySet<string>) {
  return buildModelRoutingRecommendations({
    periodKey: "2026-11",
    runs,
    decidedKeys,
  });
}

describe("buildModelRoutingRecommendations", () => {
  it("recommends a cheaper model with comparable acceptance and cites both samples", () => {
    const result = build([
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, accepted: 4, cost: "10.00" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, accepted: 4, cost: "5.00" }),
    ]);

    expect(result.recommendations).toHaveLength(1);
    const [entry] = result.recommendations;
    expect(entry.kind).toBe(MODEL_ROUTING_KIND);
    expect(entry.subjectKey).toBe("IMPLEMENTATION|EUR|anthropic/expensive|openai/cheap");
    expect(entry.periodKey).toBe("2026-11");
    expect(entry.confidence).toBe("LOW");
    expect(entry.proposedAction).toEqual({
      type: "MODEL_ROUTING",
      taskType: "IMPLEMENTATION",
      from: EXPENSIVE,
      to: CHEAP,
      currency: "EUR",
      fromCostPerSuccess: "10.00",
      toCostPerSuccess: "5.00",
    });
    expect(entry.evidence).toMatchObject({
      modelAttribution: "PRIMARY",
      thresholds: { minSample: 5, acceptanceTolerancePoints: 5, minSavingPercent: 10 },
      taskType: "IMPLEMENTATION",
      currency: "EUR",
      acceptanceDeltaPoints: "0.0",
      savingAmount: "5.00",
      savingPercent: "50.0",
      from: {
        provider: EXPENSIVE.provider,
        model: EXPENSIVE.model,
        agentVersions: ["Agent v1"],
        runs: 5,
        knownOutcomes: 5,
        accepted: 4,
        acceptancePercent: "80.0",
        costSamples: 5,
        costPerSuccess: "10.00",
      },
      to: {
        provider: CHEAP.provider,
        model: CHEAP.model,
        runs: 5,
        knownOutcomes: 5,
        accepted: 4,
        acceptancePercent: "80.0",
        costSamples: 5,
        costPerSuccess: "5.00",
      },
    });
  });

  it("emits nothing below the sample thresholds (sparse data)", () => {
    const result = build([
      ...makeRuns(4, { provider: EXPENSIVE.provider, model: EXPENSIVE.model }),
      ...makeRuns(4, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
    ]);

    expect(result.recommendations).toEqual([]);
    expect(result.insufficientModels).toBe(2);
  });

  it("does not treat a model with too few successful costed runs as adequate", () => {
    const expensive = makeRuns(5, {
      provider: EXPENSIVE.provider,
      model: EXPENSIVE.model,
    });
    // Fifth run is not a success: known outcome, but no cost sample.
    expensive[4] = { ...expensive[4], result: "FAILED", outcome: "FAILED" };
    const result = build([
      ...expensive,
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
    ]);

    expect(result.recommendations).toEqual([]);
    expect(result.insufficientModels).toBe(1);
  });

  it("refuses a cheaper model whose acceptance is more than 5 points lower", () => {
    const result = build([
      ...makeRuns(20, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, accepted: 20 }),
      ...makeRuns(20, {
        provider: CHEAP.provider,
        model: CHEAP.model,
        accepted: 18,
        cost: "5.00",
      }),
    ]);

    expect(result.recommendations).toEqual([]);
    expect(
      hasComparableAcceptance({
        currentAccepted: 20,
        currentKnown: 20,
        candidateAccepted: 18,
        candidateKnown: 20,
      }),
    ).toBe(false);
  });

  it("accepts exactly 5 percentage points lower acceptance (inclusive boundary)", () => {
    expect(
      hasComparableAcceptance({
        currentAccepted: 20,
        currentKnown: 20,
        candidateAccepted: 19,
        candidateKnown: 20,
      }),
    ).toBe(true);

    const result = build([
      ...makeRuns(20, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, accepted: 20 }),
      ...makeRuns(20, {
        provider: CHEAP.provider,
        model: CHEAP.model,
        accepted: 19,
        cost: "5.00",
      }),
    ]);
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0].evidence.acceptanceDeltaPoints).toBe("-5.0");
  });

  it("requires at least a 10 % saving (inclusive boundary) and a positive baseline", () => {
    const current = new Decimal("10.00");
    expect(
      hasMeaningfulSaving({ currentCost: current, candidateCost: new Decimal("9.00") }),
    ).toBe(true);
    expect(
      hasMeaningfulSaving({ currentCost: current, candidateCost: new Decimal("9.01") }),
    ).toBe(false);
    expect(
      hasMeaningfulSaving({ currentCost: new Decimal("0"), candidateCost: new Decimal("0") }),
    ).toBe(false);

    const notEnough = build([
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, cost: "10.00" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "9.01" }),
    ]);
    expect(notEnough.recommendations).toEqual([]);

    const enough = build([
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, cost: "10.00" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "9.00" }),
    ]);
    expect(enough.recommendations).toHaveLength(1);
  });

  it("uses the median cost per successful run and resists a spiky month", () => {
    const expensive = [
      ...[10, 10, 10, 10, 100].map((cost, index) =>
        run({ runId: `exp-${index}`, costs: [{ amount: String(cost), currency: "EUR" }] }),
      ),
    ];
    const cheap = makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" });
    const result = build([...expensive, ...cheap]);

    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0].evidence.from.costPerSuccess).toBe("10.00");
    expect(result.recommendations[0].evidence.to.costPerSuccess).toBe("5.00");
  });

  it("sums a run's linked costs per currency and ignores successful runs with no cost", () => {
    const expensive = Array.from({ length: 5 }, (_, index) =>
      run({
        runId: `exp-${index}`,
        costs: [
          { amount: "6.00", currency: "EUR" },
          { amount: "4.00", currency: "EUR" },
        ],
      }),
    );
    const cheap = [
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
      run({
        runId: "cheap-no-cost",
        provider: CHEAP.provider,
        model: CHEAP.model,
        costs: [],
      }),
    ];
    const result = build([...expensive, ...cheap]);

    const [entry] = result.recommendations;
    expect(entry.evidence.from.costSamples).toBe(5);
    expect(entry.evidence.from.costPerSuccess).toBe("10.00");
    // The costless success is known for acceptance but not counted as a zero cost.
    expect(entry.evidence.to.runs).toBe(6);
    expect(entry.evidence.to.costSamples).toBe(5);
  });

  it("pools agents and versions using the same model and lists them in evidence", () => {
    const result = build([
      ...makeRuns(3, {
        provider: EXPENSIVE.provider,
        model: EXPENSIVE.model,
        agentName: "Alpha",
        version: 2,
      }),
      ...makeRuns(2, {
        provider: EXPENSIVE.provider,
        model: EXPENSIVE.model,
        agentName: "Beta",
        version: 1,
      }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
    ]);

    const [entry] = result.recommendations;
    expect(entry.evidence.from.runs).toBe(5);
    expect(entry.evidence.from.agentVersions).toEqual(["Alpha v2", "Beta v1"]);
  });

  it("never mixes currencies and compares each currency separately", () => {
    const result = build([
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, cost: "10.00", currency: "EUR" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00", currency: "EUR" }),
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, cost: "10.00", currency: "USD" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "9.50", currency: "USD" }),
    ]);

    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0].currency).toBe("EUR");
  });

  it("excludes UNKNOWN task classes, UNKNOWN outcomes and PARTIAL from acceptance", () => {
    const expensive = [
      ...makeRuns(4, { provider: EXPENSIVE.provider, model: EXPENSIVE.model }),
      run({
        runId: "partial",
        outcome: "PARTIAL",
        costs: [{ amount: "10.00", currency: "EUR" }],
      }),
      run({
        runId: "unknown-outcome",
        outcome: "UNKNOWN",
        costs: [{ amount: "10.00", currency: "EUR" }],
      }),
    ];
    const cheapest = makeRuns(5, {
      provider: CHEAP.provider,
      model: CHEAP.model,
      cost: "5.00",
      accepted: 4,
    });
    const unknownTask = makeRuns(5, {
      provider: "google",
      model: "free",
      cost: "1.00",
      taskType: "UNKNOWN",
    });
    const result = build([...expensive, ...cheapest, ...unknownTask]);

    expect(result.recommendations).toHaveLength(1);
    const [entry] = result.recommendations;
    expect(entry.evidence.from.knownOutcomes).toBe(5);
    expect(entry.evidence.from.accepted).toBe(4);
    expect(entry.evidence.from.acceptancePercent).toBe("80.0");
    expect(entry.evidence.to.acceptancePercent).toBe("80.0");
  });

  it("picks the cheapest comparable target and skips a non-comparable cheap model", () => {
    const result = build([
      ...makeRuns(5, { provider: "anthropic", model: "expensive", cost: "10.00" }),
      ...makeRuns(5, { provider: "openai", model: "mid", cost: "8.00" }),
      ...makeRuns(5, { provider: "google", model: "broken-cheap", cost: "1.00", accepted: 2 }),
      ...makeRuns(5, { provider: "mistral", model: "cheap2", cost: "6.00" }),
    ]);

    const fromExpensive = result.recommendations.find(
      (entry) => entry.from.model === "expensive",
    )!;
    expect(fromExpensive.to).toEqual({ provider: "mistral", model: "cheap2" });

    const fromMid = result.recommendations.find((entry) => entry.from.model === "mid")!;
    expect(fromMid.to).toEqual({ provider: "mistral", model: "cheap2" });
    // broken-cheap is never proposed as a target.
    expect(result.recommendations.every((entry) => entry.to.model !== "broken-cheap")).toBe(true);
  });

  it("sorts deterministically and hides keys with a current decision", () => {
    const runs = [
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, taskType: "TEST" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00", taskType: "TEST" }),
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, taskType: "IMPLEMENTATION" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00", taskType: "IMPLEMENTATION" }),
    ];
    const result = build(runs);
    expect(result.recommendations.map((entry) => entry.taskType)).toEqual([
      "IMPLEMENTATION",
      "TEST",
    ]);

    const hidden = build(runs, new Set(["IMPLEMENTATION|EUR|anthropic/expensive|openai/cheap"]));
    expect(hidden.recommendations.map((entry) => entry.taskType)).toEqual(["TEST"]);
  });

  it("raises confidence with the smallest sample on both sides", () => {
    const medium = build([
      ...makeRuns(10, { provider: EXPENSIVE.provider, model: EXPENSIVE.model }),
      ...makeRuns(10, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
    ]);
    expect(medium.recommendations[0].confidence).toBe("MEDIUM");

    const high = build([
      ...makeRuns(20, { provider: EXPENSIVE.provider, model: EXPENSIVE.model }),
      ...makeRuns(20, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
    ]);
    expect(high.recommendations[0].confidence).toBe("HIGH");
  });
});

describe("evaluateRoutingOutcome", () => {
  function baselineEvidence(): ModelRoutingEvidence {
    return build([
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model, cost: "10.00" }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
    ]).recommendations[0].evidence;
  }

  const DECIDED_AT = new Date("2026-11-15T10:00:00.000Z");

  it("confirms the outcome from enough post-acceptance runs of the proposed model", () => {
    const outcome = evaluateRoutingOutcome({
      baseline: baselineEvidence(),
      decidedAt: DECIDED_AT,
      runs: [
        ...makeRuns(5, {
          provider: CHEAP.provider,
          model: CHEAP.model,
          cost: "5.00",
          createdAt: DECIDED_AT,
        }),
        // Pre-acceptance runs are ignored.
        ...makeRuns(5, {
          provider: CHEAP.provider,
          model: CHEAP.model,
          cost: "1.00",
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
        }),
      ],
    });

    expect(outcome?.code).toBe("CONFIRMED");
    expect(outcome?.evidence).toMatchObject({
      taskType: "IMPLEMENTATION",
      currency: "EUR",
      target: CHEAP,
      knownOutcomes: 5,
      accepted: 5,
      acceptancePercent: "100.0",
      costSamples: 5,
      costPerSuccess: "5.00",
      baselineAcceptancePercent: "100.0",
      baselineCostPerSuccess: "10.00",
      acceptanceDeltaPoints: "0.0",
      savingPercent: "50.0",
    });
  });

  it("returns null while the post-acceptance sample is below the threshold", () => {
    expect(
      evaluateRoutingOutcome({
        baseline: baselineEvidence(),
        decidedAt: DECIDED_AT,
        runs: makeRuns(4, {
          provider: CHEAP.provider,
          model: CHEAP.model,
          cost: "5.00",
          createdAt: DECIDED_AT,
        }),
      }),
    ).toBeNull();
  });

  it("marks the outcome not confirmed when observed acceptance degrades past tolerance", () => {
    const outcome = evaluateRoutingOutcome({
      baseline: baselineEvidence(),
      decidedAt: DECIDED_AT,
      runs: makeRuns(5, {
        provider: CHEAP.provider,
        model: CHEAP.model,
        cost: "5.00",
        accepted: 3,
        createdAt: DECIDED_AT,
      }),
    });

    expect(outcome?.code).toBe("NOT_CONFIRMED");
    expect(outcome?.evidence.acceptancePercent).toBe("60.0");
  });

  it("marks the outcome not confirmed when the observed cost saving is under 10 %", () => {
    const outcome = evaluateRoutingOutcome({
      baseline: baselineEvidence(),
      decidedAt: DECIDED_AT,
      runs: makeRuns(5, {
        provider: CHEAP.provider,
        model: CHEAP.model,
        cost: "9.50",
        createdAt: DECIDED_AT,
      }),
    });

    expect(outcome?.code).toBe("NOT_CONFIRMED");
    expect(outcome?.evidence.savingPercent).toBe("5.0");
  });
});

describe("stored payload parsing", () => {
  it("accepts valid routing action and evidence and rejects malformed values", () => {
    const [recommendation] = build([
      ...makeRuns(5, { provider: EXPENSIVE.provider, model: EXPENSIVE.model }),
      ...makeRuns(5, { provider: CHEAP.provider, model: CHEAP.model, cost: "5.00" }),
    ]).recommendations;

    expect(parseModelRoutingAction(recommendation.proposedAction)).toEqual(
      recommendation.proposedAction,
    );
    expect(parseModelRoutingAction({ ...recommendation.proposedAction, taskType: "BAD" })).toBeNull();
    expect(
      parseModelRoutingAction({ ...recommendation.proposedAction, fromCostPerSuccess: "10" }),
    ).toBeNull();

    expect(parseModelRoutingEvidence(recommendation.evidence)).toEqual(recommendation.evidence);
    expect(parseModelRoutingEvidence({})).toBeNull();
    expect(parseRoutingOutcomeEvidence({ taskType: "IMPLEMENTATION" })).toBeNull();
  });
});
