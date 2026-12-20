import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { AlertKind, AlertRuleConfig } from "@/modules/alerts/domain";
import {
  evaluateAiCostAcceptance,
  evaluateGrowingRework,
  type AiCostAcceptanceRow,
} from "./alerts";

function rule(kind: AlertKind, thresholdPercent: string | null, enabled = true): AlertRuleConfig {
  return {
    kind,
    enabled,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: thresholdPercent === null ? null : new Decimal(thresholdPercent),
    thresholdDays: null,
  };
}

const months = { monthKey: "2026-06", previousMonthKey: "2026-05" };

describe("evaluateGrowingRework", () => {
  it("fires when distinct signals increase by at least the configured percent", () => {
    const candidates = evaluateGrowingRework({ current: 6, previous: 4 }, rule("GROWING_REWORK", "50"), months);

    expect(candidates).toEqual([
      {
        kind: "GROWING_REWORK",
        fingerprint: "growing-rework:2026-06",
        inputs: {
          month: "2026-06",
          previousMonth: "2026-05",
          currentSignals: "6",
          previousSignals: "4",
          growthPercent: "50.0",
          thresholdPercent: "50.0",
        },
      },
    ]);
  });

  it("requires a strict increase and stays quiet without a previous baseline", () => {
    // 5 vs 4 = +25 % < 50 %.
    expect(evaluateGrowingRework({ current: 5, previous: 4 }, rule("GROWING_REWORK", "50"), months)).toEqual([]);
    // No previous signal: no baseline to compare against.
    expect(evaluateGrowingRework({ current: 9, previous: 0 }, rule("GROWING_REWORK", "50"), months)).toEqual([]);
    // Equal counts never count as growth, even with a zero threshold.
    expect(evaluateGrowingRework({ current: 4, previous: 4 }, rule("GROWING_REWORK", "0"), months)).toEqual([]);
    expect(evaluateGrowingRework({ current: 6, previous: 4 }, rule("GROWING_REWORK", "50", false), months)).toEqual([]);
  });

  it("uses the default 50 % threshold when empty", () => {
    expect(evaluateGrowingRework({ current: 6, previous: 4 }, rule("GROWING_REWORK", null), months)).toHaveLength(1);
    expect(evaluateGrowingRework({ current: 5, previous: 4 }, rule("GROWING_REWORK", null), months)).toEqual([]);
  });
});

const row = (extra: Partial<AiCostAcceptanceRow> = {}): AiCostAcceptanceRow => ({
  currency: "EUR",
  currentCost: new Decimal("120.00"),
  previousCost: new Decimal("100.00"),
  currentAccepted: 9,
  currentKnown: 20,
  previousAccepted: 12,
  previousKnown: 16,
  ...extra,
});

describe("evaluateAiCostAcceptance", () => {
  it("fires when AI cost rises by the threshold while acceptance falls", () => {
    const candidates = evaluateAiCostAcceptance([row()], rule("AI_COST_ACCEPTANCE_DROP", "20"), months);

    expect(candidates).toEqual([
      {
        kind: "AI_COST_ACCEPTANCE_DROP",
        fingerprint: "ai-cost-acceptance:EUR:2026-06",
        inputs: {
          currency: "EUR",
          month: "2026-06",
          previousMonth: "2026-05",
          currentCost: "120.00",
          previousCost: "100.00",
          costGrowthPercent: "20.0",
          currentAcceptancePercent: "45.0",
          previousAcceptancePercent: "75.0",
          currentAccepted: "9",
          currentKnown: "20",
          previousAccepted: "12",
          previousKnown: "16",
          thresholdPercent: "20.0",
        },
      },
    ]);
  });

  it("requires the cost growth threshold and a strict acceptance fall", () => {
    // +19 % < 20 %.
    expect(
      evaluateAiCostAcceptance(
        [row({ currentCost: new Decimal("119.00") })],
        rule("AI_COST_ACCEPTANCE_DROP", "20"),
        months,
      ),
    ).toEqual([]);
    // Acceptance equal: 10/20 vs 8/16 = 50 % both.
    expect(
      evaluateAiCostAcceptance(
        [row({ currentAccepted: 10, currentKnown: 20, previousAccepted: 8, previousKnown: 16 })],
        rule("AI_COST_ACCEPTANCE_DROP", "20"),
        months,
      ),
    ).toEqual([]);
    // Acceptance higher: 12/20 = 60 % > 75 %? no: use 15/20 = 75 % equal; 16/20 = 80 % higher.
    expect(
      evaluateAiCostAcceptance(
        [row({ currentAccepted: 16, currentKnown: 20 })],
        rule("AI_COST_ACCEPTANCE_DROP", "20"),
        months,
      ),
    ).toEqual([]);
    // Cost falling: never fires.
    expect(
      evaluateAiCostAcceptance(
        [row({ currentCost: new Decimal("80.00") })],
        rule("AI_COST_ACCEPTANCE_DROP", "0"),
        months,
      ),
    ).toEqual([]);
  });

  it("stays quiet without a previous cost or with fewer than 5 known outcomes either month", () => {
    expect(
      evaluateAiCostAcceptance(
        [row({ previousCost: new Decimal("0.00") })],
        rule("AI_COST_ACCEPTANCE_DROP", "0"),
        months,
      ),
    ).toEqual([]);
    expect(
      evaluateAiCostAcceptance(
        [row({ currentKnown: 4, currentAccepted: 1 })],
        rule("AI_COST_ACCEPTANCE_DROP", "0"),
        months,
      ),
    ).toEqual([]);
    expect(
      evaluateAiCostAcceptance(
        [row({ previousKnown: 4, previousAccepted: 4 })],
        rule("AI_COST_ACCEPTANCE_DROP", "0"),
        months,
      ),
    ).toEqual([]);
    expect(
      evaluateAiCostAcceptance([row()], rule("AI_COST_ACCEPTANCE_DROP", "20", false), months),
    ).toEqual([]);
  });

  it("compares acceptance rates exactly and keeps currencies apart", () => {
    // 1/3 vs 2/6: equal rates, not a fall.
    expect(
      evaluateAiCostAcceptance(
        [row({ currentAccepted: 1, currentKnown: 3, previousAccepted: 2, previousKnown: 6 })],
        rule("AI_COST_ACCEPTANCE_DROP", "0"),
        months,
      ),
    ).toEqual([]);

    const candidates = evaluateAiCostAcceptance(
      [
        row({ currency: "USD", currentCost: new Decimal("60.00"), previousCost: new Decimal("50.00") }),
        row({ currency: "EUR" }),
      ],
      rule("AI_COST_ACCEPTANCE_DROP", "20"),
      months,
    );
    expect(candidates.map((candidate) => candidate.fingerprint)).toEqual([
      "ai-cost-acceptance:EUR:2026-06",
      "ai-cost-acceptance:USD:2026-06",
    ]);
  });
});
