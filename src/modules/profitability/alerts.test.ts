import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { AlertKind, AlertRuleConfig } from "@/modules/alerts/domain";
import {
  evaluateProjectBudgetOverrun,
  evaluateProjectMarginErosion,
  type ProjectBudgetOverrunInput,
  type ProjectMarginInput,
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

const budgetRow = (extra: Partial<ProjectBudgetOverrunInput> = {}): ProjectBudgetOverrunInput => ({
  projectId: "P1",
  projectName: "Refonte",
  currency: "EUR",
  impliedTotal: new Decimal("1000.00"),
  retainedTotal: new Decimal("1200.00"),
  estimateDate: parseDateOnly("2026-06-15"),
  ...extra,
});

describe("evaluateProjectBudgetOverrun", () => {
  it("fires when the retained forecast exceeds the implied estimate by more than the margin", () => {
    const candidates = evaluateProjectBudgetOverrun([budgetRow()], rule("PROJECT_BUDGET_OVERRUN", "10"), {
      monthKey: "2026-06",
    });

    expect(candidates).toEqual([
      {
        kind: "PROJECT_BUDGET_OVERRUN",
        fingerprint: "project-budget-overrun:P1:EUR:2026-06",
        inputs: {
          projectName: "Refonte",
          currency: "EUR",
          month: "2026-06",
          impliedTotal: "1000.00",
          retainedTotal: "1200.00",
          overrun: "200.00",
          overrunPercent: "20.0",
          estimateDate: "2026-06-15",
          thresholdPercent: "10.0",
        },
      },
    ]);
  });

  it("uses a strict comparison and a zero default margin", () => {
    // Exactly 20 % with a 20 % margin: not above it.
    expect(
      evaluateProjectBudgetOverrun([budgetRow()], rule("PROJECT_BUDGET_OVERRUN", "20"), {
        monthKey: "2026-06",
      }),
    ).toEqual([]);
    expect(
      evaluateProjectBudgetOverrun([budgetRow()], rule("PROJECT_BUDGET_OVERRUN", null), {
        monthKey: "2026-06",
      }),
    ).toHaveLength(1);
    // Equal retained and implied totals: no overrun at all.
    expect(
      evaluateProjectBudgetOverrun(
        [budgetRow({ retainedTotal: new Decimal("1000.00") })],
        rule("PROJECT_BUDGET_OVERRUN", "0"),
        { monthKey: "2026-06" },
      ),
    ).toEqual([]);
  });

  it("stays quiet without a positive implied total or when disabled", () => {
    expect(
      evaluateProjectBudgetOverrun([budgetRow({ impliedTotal: new Decimal("0.00") })], rule("PROJECT_BUDGET_OVERRUN", "0"), {
        monthKey: "2026-06",
      }),
    ).toEqual([]);
    expect(
      evaluateProjectBudgetOverrun([budgetRow()], rule("PROJECT_BUDGET_OVERRUN", "0", false), {
        monthKey: "2026-06",
      }),
    ).toEqual([]);
  });

  it("orders candidates deterministically by project name then currency", () => {
    const rows = [
      budgetRow({ projectId: "P2", projectName: "Audit", currency: "USD" }),
      budgetRow({ projectId: "P1", projectName: "Refonte", currency: "EUR" }),
      budgetRow({ projectId: "P3", projectName: "Audit", currency: "EUR" }),
    ];
    const candidates = evaluateProjectBudgetOverrun(rows, rule("PROJECT_BUDGET_OVERRUN", "0"), {
      monthKey: "2026-06",
    });
    expect(candidates.map((candidate) => candidate.fingerprint)).toEqual([
      "project-budget-overrun:P3:EUR:2026-06",
      "project-budget-overrun:P2:USD:2026-06",
      "project-budget-overrun:P1:EUR:2026-06",
    ]);
  });
});

const marginRow = (extra: Partial<ProjectMarginInput> = {}): ProjectMarginInput => ({
  projectId: "P1",
  projectName: "Refonte",
  currency: "EUR",
  revenue: new Decimal("800.00"),
  contributionMargin: new Decimal("120.00"),
  ...extra,
});

describe("evaluateProjectMarginErosion", () => {
  it("fires when the month's margin rate is strictly below the target", () => {
    const candidates = evaluateProjectMarginErosion([marginRow()], rule("PROJECT_MARGIN_EROSION", "20"), {
      monthKey: "2026-06",
    });

    expect(candidates).toEqual([
      {
        kind: "PROJECT_MARGIN_EROSION",
        fingerprint: "project-margin-erosion:P1:EUR:2026-06",
        inputs: {
          projectName: "Refonte",
          currency: "EUR",
          month: "2026-06",
          revenue: "800.00",
          margin: "120.00",
          marginPercent: "15.0",
          thresholdPercent: "20.0",
        },
      },
    ]);
  });

  it("does not fire exactly at the target, and stays quiet without positive revenue", () => {
    // 160 / 800 = 20 % exactly.
    expect(
      evaluateProjectMarginErosion(
        [marginRow({ contributionMargin: new Decimal("160.00") })],
        rule("PROJECT_MARGIN_EROSION", "20"),
        { monthKey: "2026-06" },
      ),
    ).toEqual([]);
    expect(
      evaluateProjectMarginErosion(
        [marginRow({ revenue: new Decimal("0.00"), contributionMargin: new Decimal("-100.00") })],
        rule("PROJECT_MARGIN_EROSION", "20"),
        { monthKey: "2026-06" },
      ),
    ).toEqual([]);
  });

  it("fires on a negative margin when the target is zero, and stays quiet when disabled", () => {
    const negative = evaluateProjectMarginErosion(
      [marginRow({ contributionMargin: new Decimal("-50.00") })],
      rule("PROJECT_MARGIN_EROSION", "0"),
      { monthKey: "2026-06" },
    );
    expect(negative).toHaveLength(1);
    expect(negative[0].inputs.marginPercent).toBe("-6.3");
    expect(
      evaluateProjectMarginErosion([marginRow()], rule("PROJECT_MARGIN_EROSION", "20", false), {
        monthKey: "2026-06",
      }),
    ).toEqual([]);
  });

  it("uses the default target of 20 % when the rule has no threshold", () => {
    expect(
      evaluateProjectMarginErosion([marginRow()], rule("PROJECT_MARGIN_EROSION", null), {
        monthKey: "2026-06",
      }),
    ).toHaveLength(1);
  });
});
