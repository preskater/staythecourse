import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { AlertRuleConfig } from "@/modules/alerts/domain";
import { planAlertChanges } from "@/modules/alerts/lifecycle";
import type { RecurrenceFrequency } from "@/modules/budget/recurrence";
import type { AiSubscription } from "./subscriptions";
import {
  evaluateCostWaste,
  evaluateDuplicatedTools,
  evaluateExpensiveFallbacks,
  evaluateExpiringCredits,
  evaluateIdleSeats,
  evaluateRunawayKeys,
  evaluateUnusualBurn,
  type AgentModelPolicy,
  type KeyDay,
  type MeteredDay,
  type ModelSpend,
  type SeatReading,
  type SubscriptionUsage,
  type WasteSignals,
} from "./waste";

/** Fictitious data only, with a fixed clock: 2026-10-09. */

const NOW = new Date(Date.UTC(2026, 9, 9, 12, 0));
const MONTH = "2026-10";
const TODAY = new Date(Date.UTC(2026, 9, 9));
const DAY_MS = 86_400_000;

const day = (offset: number): string => new Date(TODAY.getTime() - offset * DAY_MS).toISOString().slice(0, 10);

function rule(kind: AlertRuleConfig["kind"], overrides: Partial<AlertRuleConfig> = {}): AlertRuleConfig {
  return {
    kind,
    enabled: true,
    thresholdAmount: null,
    thresholdCurrency: null,
    thresholdPercent: null,
    thresholdDays: null,
    ...overrides,
  };
}

const options = { now: NOW, monthKey: MONTH };

/** `count` baseline days (28 by default), starting after the 7-day recent window. */
function metered(amount: number, count = 28, currency: "EUR" | "USD" = "EUR"): MeteredDay[] {
  return Array.from({ length: count }, (_, index) => ({
    day: day(7 + index),
    currency,
    amount: new Decimal(amount),
  }));
}

function recent(amount: number, count = 7, currency: "EUR" | "USD" = "EUR"): MeteredDay[] {
  return Array.from({ length: count }, (_, index) => ({
    day: day(index),
    currency,
    amount: new Decimal(amount),
  }));
}

function subscription(overrides: Partial<AiSubscription> = {}): AiSubscription {
  return {
    id: "sub-1",
    provider: "OpenAI",
    plan: "Team",
    seats: 5,
    seatPrice: new Decimal(20),
    currency: "EUR",
    frequency: "MONTHLY" as RecurrenceFrequency,
    startDate: new Date(Date.UTC(2026, 8, 15)),
    cancelledOn: null,
    allowance: new Decimal(100),
    ownerId: null,
    allocationPolicyId: null,
    createdBy: "owner-1",
    notes: null,
    ...overrides,
  };
}

describe("evaluateUnusualBurn", () => {
  it("stays quiet on empty data", () => {
    expect(evaluateUnusualBurn([], rule("UNUSUAL_BURN"), options)).toEqual([]);
  });

  it("stays quiet on a sparse baseline, even with a high recent day", () => {
    // Only four baseline days with an entry: below the documented minimum.
    expect(
      evaluateUnusualBurn([...metered(10, 4), ...recent(200)], rule("UNUSUAL_BURN"), options),
    ).toEqual([]);
  });

  it("stays quiet when the recent window has no entry", () => {
    expect(evaluateUnusualBurn(metered(10), rule("UNUSUAL_BURN"), options)).toEqual([]);
  });

  it("fires when the recent daily burn is at or above the threshold", () => {
    // Baseline: 28 × 10 → 10/day. Recent: 7 × 15 → 15/day, exactly +50 %.
    const candidates = evaluateUnusualBurn(
      [...metered(10), ...recent(15)],
      rule("UNUSUAL_BURN", { thresholdPercent: new Decimal(50) }),
      options,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("UNUSUAL_BURN");
    expect(candidates[0].fingerprint).toBe("unusual-burn:EUR:2026-10");
    expect(candidates[0].inputs.recentDaily).toBe("15.00");
    expect(candidates[0].inputs.baselineDaily).toBe("10.00");
    expect(candidates[0].inputs.increasePercent).toBe("50.0");
  });

  it("does not fire just below the threshold", () => {
    // Recent 14.9/day is +49 %.
    expect(
      evaluateUnusualBurn(
        [...metered(10), ...recent(14.9)],
        rule("UNUSUAL_BURN", { thresholdPercent: new Decimal(50) }),
        options,
      ),
    ).toEqual([]);
  });

  it("stays quiet when the baseline is a refund, not a positive burn", () => {
    expect(
      evaluateUnusualBurn([...metered(-10), ...recent(50)], rule("UNUSUAL_BURN"), options),
    ).toEqual([]);
  });

  it("respects the enabled switch", () => {
    expect(
      evaluateUnusualBurn(
        [...metered(10), ...recent(100)],
        rule("UNUSUAL_BURN", { enabled: false }),
        options,
      ),
    ).toEqual([]);
  });
});

describe("evaluateIdleSeats", () => {
  const seat = (overrides: Partial<SeatReading> = {}): SeatReading => ({
    organization: "acme",
    day: day(1),
    total: 10,
    active: 6,
    inactive: 4,
    ...overrides,
  });

  it("stays quiet on empty data", () => {
    expect(evaluateIdleSeats([], rule("IDLE_SEATS"), options)).toEqual([]);
  });

  it("fires at or above the inactive share", () => {
    const candidates = evaluateIdleSeats([seat()], rule("IDLE_SEATS", { thresholdPercent: new Decimal(25) }), options);

    expect(candidates).toHaveLength(1);
    expect(candidates[0].fingerprint).toBe("idle-seats:acme");
    expect(candidates[0].inputs.inactiveShare).toBe("40.0");
  });

  it("stays quiet below the share", () => {
    expect(
      evaluateIdleSeats(
        [seat({ active: 9, inactive: 1 })],
        rule("IDLE_SEATS", { thresholdPercent: new Decimal(25) }),
        options,
      ),
    ).toEqual([]);
  });

  it("ignores a stale reading: old data cannot prove idleness", () => {
    expect(
      evaluateIdleSeats([seat({ day: day(15) })], rule("IDLE_SEATS", { thresholdDays: 14 }), options),
    ).toEqual([]);
  });

  it("stays quiet with no seats or no inactive seat", () => {
    expect(evaluateIdleSeats([seat({ total: 0, active: 0 })], rule("IDLE_SEATS"), options)).toEqual([]);
    expect(evaluateIdleSeats([seat({ inactive: 0, active: 10 })], rule("IDLE_SEATS"), options)).toEqual([]);
  });
});

describe("evaluateDuplicatedTools", () => {
  it("stays quiet on empty data and a single subscription", () => {
    expect(evaluateDuplicatedTools([], rule("DUPLICATED_TOOLS"), options)).toEqual([]);
    expect(evaluateDuplicatedTools([subscription()], rule("DUPLICATED_TOOLS"), options)).toEqual([]);
  });

  it("fires for two active subscriptions of the same provider and currency", () => {
    const candidates = evaluateDuplicatedTools(
      [subscription(), subscription({ id: "sub-2", plan: "API", seats: 2 })],
      rule("DUPLICATED_TOOLS"),
      options,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0].fingerprint).toBe("duplicated-tools:openai:EUR");
    expect(candidates[0].inputs.count).toBe("2");
    expect(candidates[0].inputs.seats).toBe("7");
    expect(candidates[0].inputs.plans).toBe("API, Team");
  });

  it("compares provider names case-insensitively", () => {
    const candidates = evaluateDuplicatedTools(
      [subscription({ provider: "OpenAI" }), subscription({ id: "sub-2", provider: " openai " })],
      rule("DUPLICATED_TOOLS"),
      options,
    );

    expect(candidates).toHaveLength(1);
  });

  it("ignores a cancelled subscription and a different currency", () => {
    expect(
      evaluateDuplicatedTools(
        [subscription(), subscription({ id: "sub-2", cancelledOn: new Date(Date.UTC(2026, 9, 1)) })],
        rule("DUPLICATED_TOOLS"),
        options,
      ),
    ).toEqual([]);

    expect(
      evaluateDuplicatedTools(
        [subscription(), subscription({ id: "sub-3", currency: "USD" })],
        rule("DUPLICATED_TOOLS"),
        options,
      ),
    ).toEqual([]);
  });
});

describe("evaluateRunawayKeys", () => {
  const keyDays = (amount: number, count: number, offset: number, keyId = "key_abcd1234"): KeyDay[] =>
    Array.from({ length: count }, (_, index) => ({
      day: day(offset + index),
      provider: "OPENAI",
      keyId,
      currency: "EUR",
      amount: new Decimal(amount),
    }));

  it("stays quiet on empty or unattributed data", () => {
    expect(evaluateRunawayKeys([], rule("RUNAWAY_KEY"), options)).toEqual([]);
    // Same burn shape but two different keys: neither has a baseline of its own.
    expect(
      evaluateRunawayKeys(
        [...keyDays(10, 4, 7, "key_a"), ...keyDays(200, 7, 0, "key_b")],
        rule("RUNAWAY_KEY"),
        options,
      ),
    ).toEqual([]);
  });

  it("fires when one key doubles its own baseline and masks the identifier", () => {
    const candidates = evaluateRunawayKeys(
      [...keyDays(10, 28, 7), ...keyDays(20, 7, 0)],
      rule("RUNAWAY_KEY", { thresholdPercent: new Decimal(100) }),
      options,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0].fingerprint).toBe("runaway-key:openai:key_abcd1234:EUR:2026-10");
    expect(candidates[0].inputs.keyLabel).toBe("…1234");
    expect(candidates[0].inputs.increasePercent).toBe("100.0");
  });

  it("stays quiet when a sparse key cannot establish a baseline", () => {
    expect(
      evaluateRunawayKeys(
        [...keyDays(10, 4, 7), ...keyDays(200, 7, 0)],
        rule("RUNAWAY_KEY"),
        options,
      ),
    ).toEqual([]);
  });
});

describe("evaluateExpensiveFallbacks", () => {
  const policy: AgentModelPolicy = {
    agentId: "agent-1",
    agentName: "Reviewer",
    primary: { provider: "openai", model: "gpt-mini" },
    fallbacks: [{ provider: "openai", model: "gpt-large" }],
  };
  const spend = (model: string, amount: number, when = day(0)): ModelSpend => ({
    day: when,
    provider: "OPENAI",
    model,
    currency: "EUR",
    amount: new Decimal(amount),
    lineCount: 3,
  });

  it("stays quiet on empty data", () => {
    expect(evaluateExpensiveFallbacks([], [], rule("EXPENSIVE_FALLBACK"), options)).toEqual([]);
  });

  it("fires when the fallback outspends the primary", () => {
    const candidates = evaluateExpensiveFallbacks(
      [policy],
      [spend("gpt-mini", 20), spend("gpt-large", 80)],
      rule("EXPENSIVE_FALLBACK", { thresholdDays: 30 }),
      options,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0].fingerprint).toBe("expensive-fallback:agent-1:openai:gpt-large:EUR:2026-10");
    expect(candidates[0].inputs.fallbackSpend).toBe("80.00");
    expect(candidates[0].inputs.primarySpend).toBe("20.00");
    expect(candidates[0].inputs.fallbackToPrimary).toBe("400.0");
  });

  it("stays quiet when the primary model has no cost line", () => {
    expect(
      evaluateExpensiveFallbacks(
        [policy],
        [spend("gpt-large", 80)],
        rule("EXPENSIVE_FALLBACK"),
        options,
      ),
    ).toEqual([]);
  });

  it("honours the percentage above the primary", () => {
    expect(
      evaluateExpensiveFallbacks(
        [policy],
        [spend("gpt-mini", 60), spend("gpt-large", 80)],
        rule("EXPENSIVE_FALLBACK", { thresholdPercent: new Decimal(50) }),
        options,
      ),
    ).toEqual([]);
  });

  it("only counts model spend inside the configured window", () => {
    // Outside the 30-day window, the fallback would outspend the primary.
    expect(
      evaluateExpensiveFallbacks(
        [policy],
        [spend("gpt-mini", 60), spend("gpt-large", 80), spend("gpt-large", 100, day(40))],
        rule("EXPENSIVE_FALLBACK", { thresholdPercent: new Decimal(50), thresholdDays: 30 }),
        options,
      ),
    ).toEqual([]);
  });
});

describe("evaluateExpiringCredits", () => {
  const usage = (overrides: Partial<SubscriptionUsage> = {}): SubscriptionUsage => ({
    subscription: subscription(),
    metered: new Decimal(58),
    renewal: new Date(Date.UTC(2026, 9, 15)),
    ...overrides,
  });

  it("stays quiet on empty data", () => {
    expect(evaluateExpiringCredits([], rule("EXPIRING_CREDITS"), options)).toEqual([]);
  });

  it("fires when unused allowance is close to its renewal", () => {
    const candidates = evaluateExpiringCredits(
      [usage()],
      rule("EXPIRING_CREDITS", { thresholdDays: 7 }),
      options,
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0].fingerprint).toBe("expiring-credits:sub-1:2026-10-15");
    expect(candidates[0].inputs.remaining).toBe("42.00");
    expect(candidates[0].inputs.daysUntil).toBe("6");
  });

  it("stays quiet without metered data: missing is not unused", () => {
    expect(
      evaluateExpiringCredits([usage({ metered: null })], rule("EXPIRING_CREDITS"), options),
    ).toEqual([]);
  });

  it("stays quiet without an allowance or beyond the window", () => {
    expect(
      evaluateExpiringCredits(
        [usage({ subscription: subscription({ allowance: null }) })],
        rule("EXPIRING_CREDITS"),
        options,
      ),
    ).toEqual([]);

    expect(
      evaluateExpiringCredits(
        [usage({ renewal: new Date(Date.UTC(2026, 9, 20)) })],
        rule("EXPIRING_CREDITS", { thresholdDays: 7 }),
        options,
      ),
    ).toEqual([]);
  });

  it("stays quiet on overage: spend above the allowance is not waste", () => {
    expect(
      evaluateExpiringCredits([usage({ metered: new Decimal(120) })], rule("EXPIRING_CREDITS"), options),
    ).toEqual([]);
  });
});

describe("evaluateCostWaste", () => {
  const rules = new Map<string, AlertRuleConfig>([
    ["UNUSUAL_BURN", rule("UNUSUAL_BURN")],
    ["IDLE_SEATS", rule("IDLE_SEATS")],
    ["DUPLICATED_TOOLS", rule("DUPLICATED_TOOLS")],
    ["RUNAWAY_KEY", rule("RUNAWAY_KEY")],
    ["EXPENSIVE_FALLBACK", rule("EXPENSIVE_FALLBACK")],
    ["EXPIRING_CREDITS", rule("EXPIRING_CREDITS")],
  ]);
  const ruleFor = (kind: string) => rules.get(kind)!;

  const signals = (overrides: Partial<WasteSignals> = {}): WasteSignals => ({
    meteredDays: [],
    seats: [],
    keys: [],
    models: [],
    agentPolicies: [],
    subscriptions: [],
    subscriptionUsage: [],
    keyDataComplete: true,
    ...overrides,
  });

  it("returns nothing for an empty snapshot", () => {
    expect(evaluateCostWaste(signals(), ruleFor, options)).toEqual([]);
  });

  it("stays silent on partial cost-line reads for key and fallback rules", () => {
    const partial = signals({
      keyDataComplete: false,
      keys: [
        ...Array.from({ length: 28 }, (_, index) => ({
          day: day(7 + index),
          provider: "OPENAI",
          keyId: "key_1",
          currency: "EUR" as const,
          amount: new Decimal(10),
        })),
        ...Array.from({ length: 7 }, (_, index) => ({
          day: day(index),
          provider: "OPENAI",
          keyId: "key_1",
          currency: "EUR" as const,
          amount: new Decimal(20),
        })),
      ],
    });

    expect(evaluateCostWaste(partial, ruleFor, options)).toEqual([]);
  });

  it("collects every enabled detector in one pass", () => {
    const found = evaluateCostWaste(
      signals({
        meteredDays: [...metered(10), ...recent(15)],
        seats: [{ organization: "acme", day: day(1), total: 10, active: 6, inactive: 4 }],
        subscriptions: [subscription(), subscription({ id: "sub-2" })],
        subscriptionUsage: [
          {
            subscription: subscription({ id: "sub-2" }),
            metered: new Decimal(58),
            renewal: new Date(Date.UTC(2026, 9, 15)),
          },
        ],
      }),
      ruleFor,
      options,
    );

    expect(found.map((candidate) => candidate.kind).sort()).toEqual(
      ["DUPLICATED_TOOLS", "EXPIRING_CREDITS", "IDLE_SEATS", "UNUSUAL_BURN"].sort(),
    );
  });
});

describe("waste alerts lifecycle", () => {
  const candidate = (fingerprint: string) => ({
    kind: "UNUSUAL_BURN" as const,
    fingerprint,
    inputs: { currency: "EUR" },
  });

  it("creates a new episode, keeps a dismissal while the condition holds, and resolves it after", () => {
    const created = planAlertChanges([], [candidate("unusual-burn:EUR:2026-10")]);
    expect(created.creates).toHaveLength(1);

    const dismissed = planAlertChanges(
      [{ id: "alert-1", fingerprint: "unusual-burn:EUR:2026-10", status: "DISMISSED" }],
      [candidate("unusual-burn:EUR:2026-10")],
    );
    expect(dismissed.refreshes).toHaveLength(1);
    expect(dismissed.creates).toEqual([]);

    const resolved = planAlertChanges(
      [{ id: "alert-1", fingerprint: "unusual-burn:EUR:2026-10", status: "DISMISSED" }],
      [],
    );
    expect(resolved.resolves).toEqual(["alert-1"]);
  });

  it("reopens a resolved episode when the condition returns", () => {
    const plan = planAlertChanges(
      [{ id: "alert-1", fingerprint: "unusual-burn:EUR:2026-10", status: "RESOLVED" }],
      [candidate("unusual-burn:EUR:2026-10")],
    );

    expect(plan.reopens).toHaveLength(1);
    expect(plan.reopens[0].id).toBe("alert-1");
  });
});
