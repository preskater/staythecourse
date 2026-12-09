import Decimal from "decimal.js";
import { toDateOnlyString } from "@/lib/dates";
import type { Currency } from "@/lib/money";
import type { AlertCandidate, AlertKind, AlertRuleConfig } from "@/modules/alerts/domain";
import { allowanceUsage, type AiSubscription } from "./subscriptions";

/**
 * Deterministic cost-waste detectors (M12-06).
 *
 * Every detector is a documented formula over data the workspace already owns: no
 * score, no model, no hidden weight. A detector returns nothing when its data is
 * missing or too sparse — an absent figure is never read as a zero, so silence means
 * "cannot conclude", not "no waste".
 *
 * | Detector             | Window (default)          | Fires when                                                       |
 * | -------------------- | ------------------------- | ---------------------------------------------------------------- |
 * | `UNUSUAL_BURN`       | 7-day window over 28 days | metered daily burn ≥ 50 % above the preceding 28-day daily mean   |
 * | `IDLE_SEATS`         | 14-day snapshot freshness | ≥ 25 % of GitHub Copilot seats inactive on the latest cycle       |
 * | `DUPLICATED_TOOLS`   | current active period     | 2+ active subscriptions for the same provider and currency        |
 * | `RUNAWAY_KEY`        | 7-day window over 28 days | one API key's daily burn ≥ 100 % above its own 28-day daily mean  |
 * | `EXPENSIVE_FALLBACK` | 30-day window             | a configured fallback model outspends its agent's primary model   |
 * | `EXPIRING_CREDITS`   | 7 days before renewal     | included allowance still unused shortly before it resets          |
 *
 * The baseline window is fixed at {@link BURN_BASELINE_DAYS}; the recent window is the
 * rule's `thresholdDays`. Burn rules require at least {@link MIN_BASELINE_ACTIVE_DAYS}
 * days with a recorded entry in the baseline and a strictly positive baseline, which is
 * what keeps a first invoice or a single refund from looking like a spike.
 */

export const BURN_BASELINE_DAYS = 28;

/** Days with a recorded entry required on each side of a burn comparison. */
export const MIN_BASELINE_ACTIVE_DAYS = 5;

/** Upper bound on a burn/fallback window, so the repository read stays bounded. */
export const WASTE_WINDOW_MAX_DAYS = 30;

const DAY_MS = 86_400_000;

/** One metered ledger day: the entry period's day, in one currency. */
export type MeteredDay = { day: string; currency: Currency; amount: Decimal };

/** One provider cost-line day, carrying the API key the provider reported. */
export type KeyDay = {
  day: string;
  provider: string;
  keyId: string;
  currency: Currency;
  amount: Decimal;
};

/** Aggregated provider cost per model and day over the read window. */
export type ModelSpend = {
  day: string;
  provider: string;
  model: string;
  currency: Currency;
  amount: Decimal;
  lineCount: number;
};

/** Latest GitHub Copilot seat reading of one organization. */
export type SeatReading = {
  organization: string;
  day: string;
  total: number;
  active: number;
  inactive: number;
};

/** Latest model policy of one active agent. */
export type AgentModelPolicy = {
  agentId: string;
  agentName: string;
  primary: { provider: string; model: string };
  fallbacks: readonly { provider: string; model: string }[];
};

/** A subscription with its current-period metered spend and next renewal. */
export type SubscriptionUsage = {
  subscription: AiSubscription;
  /** `null` means "no metered entry this period": no data, never zero usage. */
  metered: Decimal | null;
  renewal: Date | null;
};

/**
 * Everything the detectors read, already scoped to one workspace and one read window.
 * `keyDataComplete` is false when the cost-line read hit its bound: the key and model
 * detectors then stay silent instead of accusing on a partial picture.
 */
export type WasteSignals = {
  meteredDays: readonly MeteredDay[];
  seats: readonly SeatReading[];
  keys: readonly KeyDay[];
  models: readonly ModelSpend[];
  agentPolicies: readonly AgentModelPolicy[];
  subscriptions: readonly AiSubscription[];
  subscriptionUsage: readonly SubscriptionUsage[];
  keyDataComplete: boolean;
};

export type WasteEvaluationOptions = { now: Date; monthKey: string };

function utcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addDays(day: Date, days: number): Date {
  return new Date(day.getTime() + days * DAY_MS);
}

/** The last `count` UTC days, today inclusive, as day keys. */
function lastDayKeys(now: Date, count: number): Set<string> {
  const today = utcDay(now);
  const keys = new Set<string>();
  for (let offset = 0; offset < count; offset += 1) {
    keys.add(toDateOnlyString(addDays(today, -offset)));
  }
  return keys;
}

/** The recent window (today inclusive) and the fixed preceding baseline, as UTC day keys. */
function burnWindows(
  now: Date,
  window: number,
): { recent: ReadonlySet<string>; baseline: ReadonlySet<string> } {
  const today = utcDay(now);
  const recent = new Set<string>();
  const baseline = new Set<string>();

  for (let offset = 0; offset < window; offset += 1) {
    recent.add(toDateOnlyString(addDays(today, -offset)));
  }
  for (let offset = window; offset < window + BURN_BASELINE_DAYS; offset += 1) {
    baseline.add(toDateOnlyString(addDays(today, -offset)));
  }

  return { recent, baseline };
}

type AggregatedWindow = { total: Decimal; activeDays: number };

function aggregate(
  rows: readonly { day: string; currency: string; amount: Decimal }[],
  window: ReadonlySet<string>,
): Map<string, AggregatedWindow> {
  const days = new Map<string, Set<string>>();
  const totals = new Map<string, Decimal>();

  for (const row of rows) {
    if (!window.has(row.day)) continue;
    const active = days.get(row.currency) ?? new Set<string>();
    active.add(row.day);
    days.set(row.currency, active);
    totals.set(row.currency, (totals.get(row.currency) ?? new Decimal(0)).plus(row.amount));
  }

  return new Map(
    [...totals.entries()].map(([currency, total]) => [
      currency,
      { total, activeDays: days.get(currency)?.size ?? 0 },
    ]),
  );
}

/** Daily burn increase, in percent; `null` when the baseline cannot be compared. */
function increasePercent(
  recent: AggregatedWindow,
  window: number,
  baseline: AggregatedWindow,
): Decimal | null {
  if (baseline.activeDays < MIN_BASELINE_ACTIVE_DAYS) return null;
  if (!baseline.total.greaterThan(0)) return null;
  if (recent.activeDays < 1) return null;

  const recentDaily = recent.total.dividedBy(window);
  const baselineDaily = baseline.total.dividedBy(BURN_BASELINE_DAYS);

  return recentDaily.minus(baselineDaily).dividedBy(baselineDaily).times(100);
}

function oneDecimal(value: Decimal): string {
  return value.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
}

/** The configured percentage, or the detector default when empty. */
function percent(rule: AlertRuleConfig, fallback: number): Decimal {
  return rule.thresholdPercent ?? new Decimal(fallback);
}

/** The recent window in days, clamped to the read bound. */
export function windowDays(rule: AlertRuleConfig, fallback: number): number {
  const value = rule.thresholdDays ?? fallback;
  return Math.min(Math.max(Math.trunc(value), 1), WASTE_WINDOW_MAX_DAYS);
}

export function unusualBurnFingerprint(currency: string, monthKey: string): string {
  return `unusual-burn:${currency}:${monthKey}`;
}

/**
 * `UNUSUAL_BURN` — metered spend (ledger entries without the `subscription` tag) over
 * the last `windowDays`, against the fixed 28 days before it.
 *
 *   recentDaily   = Σ recent metered amount / windowDays
 *   baselineDaily = Σ baseline metered amount / 28
 *   increase      = (recentDaily − baselineDaily) / baselineDaily × 100
 *
 * Fires when `increase ≥ thresholdPercent`. Silent when either side has too few days
 * with an entry or the baseline is not strictly positive.
 */
export function evaluateUnusualBurn(
  days: readonly MeteredDay[],
  rule: AlertRuleConfig,
  options: WasteEvaluationOptions,
): AlertCandidate[] {
  if (!rule.enabled) return [];

  const window = windowDays(rule, 7);
  const threshold = percent(rule, 50);
  const { recent, baseline } = burnWindows(options.now, window);
  const recentByCurrency = aggregate(days, recent);
  const baselineByCurrency = aggregate(days, baseline);

  const candidates: AlertCandidate[] = [];

  for (const [currency, recentWindow] of recentByCurrency) {
    const baselineWindow = baselineByCurrency.get(currency);
    if (!baselineWindow) continue;

    const increase = increasePercent(recentWindow, window, baselineWindow);
    if (increase === null || increase.lessThan(threshold)) continue;

    const recentDaily = recentWindow.total.dividedBy(window);
    const baselineDaily = baselineWindow.total.dividedBy(BURN_BASELINE_DAYS);

    candidates.push({
      kind: "UNUSUAL_BURN",
      fingerprint: unusualBurnFingerprint(currency, options.monthKey),
      inputs: {
        currency,
        month: options.monthKey,
        windowDays: String(window),
        baselineDays: String(BURN_BASELINE_DAYS),
        recentTotal: recentWindow.total.toFixed(2),
        baselineTotal: baselineWindow.total.toFixed(2),
        recentDaily: recentDaily.toFixed(2),
        baselineDaily: baselineDaily.toFixed(2),
        increasePercent: oneDecimal(increase),
        thresholdPercent: threshold.toString(),
      },
    });
  }

  return candidates;
}

export function idleSeatsFingerprint(organization: string): string {
  return `idle-seats:${organization}`;
}

/**
 * `IDLE_SEATS` — GitHub Copilot's own active/inactive split on its latest cycle.
 *
 *   inactiveShare = inactiveThisCycle / total × 100
 *
 * Fires when `inactiveShare ≥ thresholdPercent` and at least one seat is inactive. A
 * snapshot older than `thresholdDays` is not used: stale data cannot assert idleness.
 */
export function evaluateIdleSeats(
  seats: readonly SeatReading[],
  rule: AlertRuleConfig,
  options: WasteEvaluationOptions,
): AlertCandidate[] {
  if (!rule.enabled) return [];

  const maxAgeDays = windowDays(rule, 14);
  const threshold = percent(rule, 25);
  const today = utcDay(options.now).getTime();
  const candidates: AlertCandidate[] = [];

  for (const seat of seats) {
    if (seat.total <= 0 || seat.inactive <= 0) continue;
    const age = Math.floor((today - Date.parse(`${seat.day}T00:00:00Z`)) / DAY_MS);
    if (!Number.isFinite(age) || age < 0 || age > maxAgeDays) continue;

    const share = new Decimal(seat.inactive).dividedBy(seat.total).times(100);
    if (share.lessThan(threshold)) continue;

    candidates.push({
      kind: "IDLE_SEATS",
      fingerprint: idleSeatsFingerprint(seat.organization),
      inputs: {
        organization: seat.organization,
        day: seat.day,
        total: String(seat.total),
        inactive: String(seat.inactive),
        active: String(seat.active),
        inactiveShare: oneDecimal(share),
        thresholdPercent: threshold.toString(),
        maxAgeDays: String(maxAgeDays),
      },
    });
  }

  return candidates;
}

export function duplicatedToolsFingerprint(provider: string, currency: string): string {
  return `duplicated-tools:${provider.trim().toLowerCase()}:${currency}`;
}

function isActive(subscription: AiSubscription, todayKey: string): boolean {
  return subscription.cancelledOn === null || toDateOnlyString(subscription.cancelledOn) > todayKey;
}

/**
 * `DUPLICATED_TOOLS` — two or more active subscriptions for the same provider and
 * currency at the same time. Provider names are compared case-insensitively; a plan's
 * identity is not used, because two plans of one provider are still two bills.
 */
export function evaluateDuplicatedTools(
  subscriptions: readonly AiSubscription[],
  rule: AlertRuleConfig,
  options: WasteEvaluationOptions,
): AlertCandidate[] {
  if (!rule.enabled) return [];

  const todayKey = toDateOnlyString(utcDay(options.now));
  const groups = new Map<string, AiSubscription[]>();

  for (const subscription of subscriptions) {
    if (!isActive(subscription, todayKey)) continue;
    const key = `${subscription.provider.trim().toLowerCase()}|${subscription.currency}`;
    groups.set(key, [...(groups.get(key) ?? []), subscription]);
  }

  return [...groups.values()].flatMap((group) => {
    if (group.length < 2) return [];
    const [first] = group;
    const plans = [...new Set(group.map((subscription) => subscription.plan))].sort((a, b) =>
      a.localeCompare(b),
    );
    const seats = group.reduce((total, subscription) => total + subscription.seats, 0);

    return [
      {
        kind: "DUPLICATED_TOOLS" as const,
        fingerprint: duplicatedToolsFingerprint(first.provider, first.currency),
        inputs: {
          provider: first.provider,
          currency: first.currency,
          count: String(group.length),
          plans: plans.join(", "),
          seats: String(seats),
        },
      },
    ];
  });
}

export function runawayKeyFingerprint(
  provider: string,
  keyId: string,
  currency: string,
  monthKey: string,
): string {
  return `runaway-key:${provider.toLowerCase()}:${keyId}:${currency}:${monthKey}`;
}

/** Never the full key identifier: the last four characters are enough to recognise it. */
export function maskKeyId(keyId: string): string {
  return keyId.length <= 4 ? "…" : `…${keyId.slice(-4)}`;
}

/**
 * `RUNAWAY_KEY` — one provider API key whose metered burn accelerates, using the same
 * window and formula as `UNUSUAL_BURN`, but per `(provider, apiKeyId, currency)`.
 *
 * Only provider cost lines that report an `apiKeyId` dimension are considered; a line
 * without one cannot be attributed and is skipped. Silent on sparse data.
 */
export function evaluateRunawayKeys(
  keys: readonly KeyDay[],
  rule: AlertRuleConfig,
  options: WasteEvaluationOptions,
): AlertCandidate[] {
  if (!rule.enabled) return [];

  const window = windowDays(rule, 7);
  const threshold = percent(rule, 100);
  const { recent, baseline } = burnWindows(options.now, window);
  const groups = new Map<string, KeyDay[]>();

  for (const row of keys) {
    const key = `${row.provider.toLowerCase()}|${row.keyId}|${row.currency}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const candidates: AlertCandidate[] = [];

  for (const group of groups.values()) {
    const [sample] = group;
    const recentWindow = aggregate(group, recent).get(sample.currency);
    const baselineWindow = aggregate(group, baseline).get(sample.currency);
    if (!recentWindow || !baselineWindow) continue;

    const increase = increasePercent(recentWindow, window, baselineWindow);
    if (increase === null || increase.lessThan(threshold)) continue;

    const recentDaily = recentWindow.total.dividedBy(window);
    const baselineDaily = baselineWindow.total.dividedBy(BURN_BASELINE_DAYS);

    candidates.push({
      kind: "RUNAWAY_KEY",
      fingerprint: runawayKeyFingerprint(
        sample.provider,
        sample.keyId,
        sample.currency,
        options.monthKey,
      ),
      inputs: {
        provider: sample.provider,
        keyLabel: maskKeyId(sample.keyId),
        currency: sample.currency,
        month: options.monthKey,
        windowDays: String(window),
        baselineDays: String(BURN_BASELINE_DAYS),
        recentTotal: recentWindow.total.toFixed(2),
        baselineTotal: baselineWindow.total.toFixed(2),
        recentDaily: recentDaily.toFixed(2),
        baselineDaily: baselineDaily.toFixed(2),
        increasePercent: oneDecimal(increase),
        thresholdPercent: threshold.toString(),
      },
    });
  }

  return candidates;
}

export function expensiveFallbackFingerprint(
  agentId: string,
  provider: string,
  model: string,
  currency: string,
  monthKey: string,
): string {
  return `expensive-fallback:${agentId}:${provider.toLowerCase()}:${model.toLowerCase()}:${currency}:${monthKey}`;
}

function modelKey(provider: string, model: string): string {
  return `${provider.toLowerCase()}|${model.toLowerCase()}`;
}

/**
 * `EXPENSIVE_FALLBACK` — a fallback model configured on an agent that outspends the
 * agent's primary model over `thresholdDays`.
 *
 *   fallbackToPrimary = fallbackSpend / primarySpend × 100
 *
 * Fires when `fallbackSpend ≥ primarySpend × (1 + thresholdPercent / 100)`, per agent,
 * fallback model and currency. Both models must have recorded cost lines in the window:
 * comparing an unknown primary cost to a known fallback cost would be a false positive.
 */
export function evaluateExpensiveFallbacks(
  policies: readonly AgentModelPolicy[],
  models: readonly ModelSpend[],
  rule: AlertRuleConfig,
  options: WasteEvaluationOptions,
): AlertCandidate[] {
  if (!rule.enabled) return [];

  const window = windowDays(rule, 30);
  const threshold = percent(rule, 0);
  const windowKeys = lastDayKeys(options.now, window);
  const totals = new Map<string, ModelSpend>();

  for (const row of models) {
    if (!windowKeys.has(row.day)) continue;
    const key = `${modelKey(row.provider, row.model)}|${row.currency}`;
    const current = totals.get(key);
    totals.set(key, {
      ...row,
      amount: current ? current.amount.plus(row.amount) : row.amount,
      lineCount: (current?.lineCount ?? 0) + row.lineCount,
    });
  }

  const aggregated = [...totals.values()];
  const candidates: AlertCandidate[] = [];

  for (const policy of policies) {
    const primaryKey = modelKey(policy.primary.provider, policy.primary.model);

    for (const fallback of policy.fallbacks) {
      const fallbackKey = modelKey(fallback.provider, fallback.model);

      for (const fallbackRow of aggregated) {
        if (modelKey(fallbackRow.provider, fallbackRow.model) !== fallbackKey) continue;

        const primaryRow = aggregated.find(
          (row) => row.currency === fallbackRow.currency && modelKey(row.provider, row.model) === primaryKey,
        );
        if (!primaryRow || primaryRow.lineCount === 0) continue;
        if (!primaryRow.amount.greaterThan(0) || !fallbackRow.amount.greaterThan(0)) continue;

        const minimum = primaryRow.amount.times(threshold.dividedBy(100).plus(1));
        if (fallbackRow.amount.lessThan(minimum)) continue;

        candidates.push({
          kind: "EXPENSIVE_FALLBACK",
          fingerprint: expensiveFallbackFingerprint(
            policy.agentId,
            fallback.provider,
            fallback.model,
            fallbackRow.currency,
            options.monthKey,
          ),
          inputs: {
            agentName: policy.agentName,
            primaryModel: policy.primary.model,
            fallbackModel: fallback.model,
            currency: fallbackRow.currency,
            month: options.monthKey,
            windowDays: String(window),
            fallbackSpend: fallbackRow.amount.toFixed(2),
            primarySpend: primaryRow.amount.toFixed(2),
            fallbackToPrimary: oneDecimal(
              fallbackRow.amount.dividedBy(primaryRow.amount).times(100),
            ),
            thresholdPercent: threshold.toString(),
          },
        });
      }
    }
  }

  return candidates;
}

export function expiringCreditsFingerprint(subscriptionId: string, renewalDay: string): string {
  return `expiring-credits:${subscriptionId}:${renewalDay}`;
}

/**
 * `EXPIRING_CREDITS` — an included allowance still unused shortly before it resets.
 *
 *   remaining = allowance − metered spend of the current period
 *
 * Fires when the next renewal falls within `thresholdDays` and `remaining > 0`. It is
 * silent when the subscription has no allowance, when there is no metered entry in the
 * period (no data), or when spend already exceeds the allowance (overage, not waste).
 */
export function evaluateExpiringCredits(
  usage: readonly SubscriptionUsage[],
  rule: AlertRuleConfig,
  options: WasteEvaluationOptions,
): AlertCandidate[] {
  if (!rule.enabled) return [];

  const days = windowDays(rule, 7);
  const today = utcDay(options.now);
  const candidates: AlertCandidate[] = [];

  for (const { subscription, metered, renewal } of usage) {
    if (subscription.allowance === null || metered === null || renewal === null) continue;
    if (!subscription.allowance.greaterThan(0)) continue;

    const daysUntil = Math.ceil((utcDay(renewal).getTime() - today.getTime()) / DAY_MS);
    if (daysUntil < 0 || daysUntil > days) continue;

    const allowance = allowanceUsage(subscription.allowance, metered);
    if (allowance.state !== "within") continue;
    if (!allowance.remaining.greaterThan(0)) continue;

    const renewalDay = toDateOnlyString(utcDay(renewal));

    candidates.push({
      kind: "EXPIRING_CREDITS",
      fingerprint: expiringCreditsFingerprint(subscription.id, renewalDay),
      inputs: {
        provider: subscription.provider,
        plan: subscription.plan,
        currency: subscription.currency,
        allowance: subscription.allowance.toFixed(2),
        used: allowance.used.toFixed(2),
        remaining: allowance.remaining.toFixed(2),
        renewalDate: renewalDay,
        daysUntil: String(daysUntil),
        thresholdDays: String(days),
      },
    });
  }

  return candidates;
}

/**
 * Runs every enabled waste detector over one signal snapshot, in a stable order.
 * Kept as one entry point so `refreshAlerts` reads the signals once.
 */
export function evaluateCostWaste(
  signals: WasteSignals,
  ruleFor: (kind: AlertKind) => AlertRuleConfig,
  options: WasteEvaluationOptions,
): AlertCandidate[] {
  return [
    ...evaluateUnusualBurn(signals.meteredDays, ruleFor("UNUSUAL_BURN"), options),
    ...evaluateIdleSeats(signals.seats, ruleFor("IDLE_SEATS"), options),
    ...evaluateDuplicatedTools(signals.subscriptions, ruleFor("DUPLICATED_TOOLS"), options),
    ...(signals.keyDataComplete
      ? evaluateRunawayKeys(signals.keys, ruleFor("RUNAWAY_KEY"), options)
      : []),
    ...(signals.keyDataComplete
      ? evaluateExpensiveFallbacks(
          signals.agentPolicies,
          signals.models,
          ruleFor("EXPENSIVE_FALLBACK"),
          options,
        )
      : []),
    ...evaluateExpiringCredits(signals.subscriptionUsage, ruleFor("EXPIRING_CREDITS"), options),
  ];
}
