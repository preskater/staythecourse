import Decimal from "decimal.js";
import { toDateOnlyString } from "@/lib/dates";
import { getPrisma } from "@/lib/db";
import { isSupportedCurrency, type Currency } from "@/lib/money";
import { SUBSCRIPTION_TAG, nextRenewal, type AiSubscription } from "./subscriptions";
import { listAiSubscriptions, readSubscriptionMetered } from "./subscription.repository";
import { readCopilotOverview } from "./copilot.repository";
import {
  BURN_BASELINE_DAYS,
  WASTE_WINDOW_MAX_DAYS,
  type AgentModelPolicy,
  type KeyDay,
  type MeteredDay,
  type ModelSpend,
  type SeatReading,
  type SubscriptionUsage,
  type WasteSignals,
} from "./waste";

/**
 * Workspace-scoped reads for the cost-waste detectors (M12-06).
 *
 * Every query is bounded: the burn ledger reads at most
 * `WASTE_WINDOW_MAX_DAYS + BURN_BASELINE_DAYS` days, the provider cost lines at most
 * {@link MAX_WASTE_COST_LINES} rows. When that cap is reached the snapshot is flagged
 * incomplete and the key/model detectors stay silent — a partial read must never look
 * like a complete one.
 */

/** Upper bound on the provider cost lines one pass reads. */
export const MAX_WASTE_COST_LINES = 5000;

/** Upper bound on the agents whose model policy is read. */
export const MAX_AGENT_POLICIES = 200;

const DAY_MS = 86_400_000;

function utcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addDays(day: Date, days: number): Date {
  return new Date(day.getTime() + days * DAY_MS);
}

function toCurrency(value: string): Currency | null {
  return isSupportedCurrency(value) ? value : null;
}

function keyIdOf(dimensions: unknown): string | null {
  if (typeof dimensions !== "object" || dimensions === null) return null;
  const value = (dimensions as Record<string, unknown>).apiKeyId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

type ModelRefRecord = { provider: string; model: string };

function modelRef(value: unknown): ModelRefRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const ref = value as { provider?: unknown; model?: unknown };
  if (typeof ref.provider !== "string" || ref.provider.trim() === "") return null;
  if (typeof ref.model !== "string" || ref.model.trim() === "") return null;
  return { provider: ref.provider, model: ref.model };
}

function modelPolicy(
  value: unknown,
): { primary: ModelRefRecord; fallbacks: ModelRefRecord[] } | null {
  if (typeof value !== "object" || value === null) return null;
  const policy = value as { primary?: unknown; fallbacks?: unknown };
  const primary = modelRef(policy.primary);
  if (!primary) return null;

  const fallbacks = Array.isArray(policy.fallbacks)
    ? policy.fallbacks
        .map(modelRef)
        .filter((ref): ref is ModelRefRecord => ref !== null)
    : [];

  return { primary, fallbacks };
}

async function readMeteredDays(
  workspaceId: string,
  start: Date,
  today: Date,
): Promise<MeteredDay[]> {
  const rows = await getPrisma().costEntry.groupBy({
    by: ["periodStart", "currency"],
    where: {
      workspaceId,
      NOT: { tags: { has: SUBSCRIPTION_TAG } },
      periodStart: { gte: start, lte: today },
    },
    _sum: { amount: true },
  });

  return rows.flatMap((row) => {
    const currency = toCurrency(row.currency);
    if (!currency) return [];
    return [
      {
        day: toDateOnlyString(row.periodStart),
        currency,
        amount: new Decimal((row._sum.amount ?? 0).toString()),
      },
    ];
  });
}

type CostLineRow = {
  provider: string;
  currency: string;
  periodStart: Date;
  amount: Decimal;
  model: string | null;
  dimensions: unknown;
};

async function readCostLines(
  workspaceId: string,
  start: Date,
  end: Date,
): Promise<{ rows: CostLineRow[]; complete: boolean }> {
  const rows = (await getPrisma().aiCostLine.findMany({
    where: { workspaceId, periodStart: { gte: start, lt: end } },
    select: {
      provider: true,
      currency: true,
      periodStart: true,
      amount: true,
      model: true,
      dimensions: true,
    },
    orderBy: { periodStart: "desc" },
    take: MAX_WASTE_COST_LINES + 1,
  })) as CostLineRow[];

  return {
    rows: rows.slice(0, MAX_WASTE_COST_LINES),
    complete: rows.length <= MAX_WASTE_COST_LINES,
  };
}

function keyDays(rows: readonly CostLineRow[]): KeyDay[] {
  return rows.flatMap((row) => {
    const keyId = keyIdOf(row.dimensions);
    const currency = toCurrency(row.currency);
    if (!keyId || !currency) return [];
    return [
      {
        day: toDateOnlyString(row.periodStart),
        provider: row.provider,
        keyId,
        currency,
        amount: new Decimal(row.amount.toString()),
      },
    ];
  });
}

function modelSpend(rows: readonly CostLineRow[]): ModelSpend[] {
  const totals = new Map<string, ModelSpend>();

  for (const row of rows) {
    if (!row.model) continue;
    const currency = toCurrency(row.currency);
    if (!currency) continue;

    const day = toDateOnlyString(row.periodStart);
    const key = `${row.provider.toLowerCase()}|${row.model.toLowerCase()}|${currency}|${day}`;
    const current = totals.get(key);
    const amount = new Decimal(row.amount.toString());

    totals.set(key, {
      day,
      provider: row.provider,
      model: row.model,
      currency,
      amount: current ? current.amount.plus(amount) : amount,
      lineCount: (current?.lineCount ?? 0) + 1,
    });
  }

  return [...totals.values()];
}

async function readAgentPolicies(workspaceId: string): Promise<AgentModelPolicy[]> {
  const rows = await getPrisma().agent.findMany({
    where: { workspaceId, status: "ACTIVE" },
    select: {
      id: true,
      name: true,
      versions: { orderBy: { version: "desc" }, take: 1, select: { modelPolicy: true } },
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: MAX_AGENT_POLICIES,
  });

  return rows.flatMap((row) => {
    const latest = row.versions[0];
    const policy = latest ? modelPolicy(latest.modelPolicy) : null;
    if (!policy) return [];
    return [{ agentId: row.id, agentName: row.name, ...policy }];
  });
}

async function readSubscriptionUsage(
  workspaceId: string,
  subscriptions: readonly AiSubscription[],
  today: Date,
): Promise<SubscriptionUsage[]> {
  const metered = await readSubscriptionMetered(workspaceId, subscriptions, today);

  return subscriptions.map((subscription) => ({
    subscription,
    metered: metered.get(subscription.id) ?? null,
    renewal: nextRenewal(subscription, today),
  }));
}

/** Everything the waste detectors need, scoped to the workspace and one `now`. */
export async function readWasteSignals(
  workspaceId: string,
  options: { now: Date },
): Promise<WasteSignals> {
  const today = utcDay(options.now);
  const burnStart = addDays(today, -(WASTE_WINDOW_MAX_DAYS + BURN_BASELINE_DAYS - 1));
  const costStart = addDays(today, -(WASTE_WINDOW_MAX_DAYS - 1));
  const tomorrow = addDays(today, 1);

  const [meteredDays, subscriptions, copilot, costLines, agentPolicies] = await Promise.all([
    readMeteredDays(workspaceId, burnStart, today),
    listAiSubscriptions(workspaceId),
    readCopilotOverview(workspaceId),
    readCostLines(workspaceId, costStart, tomorrow),
    readAgentPolicies(workspaceId),
  ]);

  const seats: SeatReading[] = copilot.seats.map((seat) => ({
    organization: seat.organization,
    day: seat.day,
    total: seat.total,
    active: seat.activeThisCycle,
    inactive: seat.inactiveThisCycle,
  }));

  const subscriptionUsage = await readSubscriptionUsage(workspaceId, subscriptions, today);

  return {
    meteredDays,
    seats,
    keys: keyDays(costLines.rows),
    models: modelSpend(costLines.rows),
    agentPolicies,
    subscriptions,
    subscriptionUsage,
    keyDataComplete: costLines.complete,
  };
}
