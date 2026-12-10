import Decimal from "decimal.js";
import { resolveProject, type ProjectMapping } from "@/modules/micro-business/mapping";
import type { CiRunnerKind, ProviderActionsBilling, ProviderCiJob } from "./domain";

/**
 * CI usage and derived costs (M14-04, generalised by M14-05). Pure, no I/O.
 *
 * Minutes come from job durations: each job is rounded up to the minute, then
 * multiplied by the configured rate factor (Linux 1, Windows 2, macOS 10 on GitHub).
 * The provider's quota/billing minutes are observed usage; the amount computed from a
 * configured rate is never observed money:
 * - a shared-runner rate produces DERIVED entries;
 * - a self-hosted rate produces ESTIMATED entries, because no invoice exists.
 *
 * Rates are configured, never hardcoded. Without a matching rate the usage is still
 * counted, but no amount is invented. Attribution uses only REPOSITORY mappings:
 * aggregate compute usage has no branch, label or milestone.
 *
 * Reconciliation compares the provider's reported minutes with the derived billable
 * minutes. The provider total covers the whole plan/namespace while jobs cover the
 * bounded tracked selection, so a gap is expected and reported, never forced to zero.
 */

/** UTC calendar month containing `date`; end is the first day of the next month. */
export function monthPeriodOf(date: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)),
    end: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)),
  };
}

export const CI_OPERATING_SYSTEMS = ["UBUNTU", "WINDOWS", "MACOS"] as const;
export type CiOperatingSystem = (typeof CI_OPERATING_SYSTEMS)[number];

export type CiMinuteRateInput = {
  /** Present when rates from several connections share a list. */
  connectionId?: string;
  runnerClass: string;
  kind: CiRunnerKind;
  amountPerMinute: Decimal.Value;
  factor: Decimal.Value;
  currency: string;
  effectiveFrom: Date;
};

export type DerivedCiCost = {
  provider: string;
  repository: string;
  projectId: string | null;
  currency: string;
  amount: Decimal;
  actuality: "derived" | "estimated";
  importKey: string;
  periodStart: Date;
  periodEnd: Date;
  billableMinutes: number;
};

export type CiCostDerivation = {
  entries: DerivedCiCost[];
  billableMinutes: number;
  unknownJobs: number;
  unknownRateJobs: number;
};

/** Operating system from GitHub runner labels; `null` when no known OS is present. */
export function ciOperatingSystem(labels: readonly string[]): CiOperatingSystem | null {
  const text = labels.join(" ").toLowerCase();
  if (text.includes("windows")) return "WINDOWS";
  if (text.includes("macos") || text.includes("mac")) return "MACOS";
  if (text.includes("ubuntu") || text.includes("linux")) return "UBUNTU";
  return null;
}

function jobMinutes(job: ProviderCiJob): { runnerClass: string; kind: CiRunnerKind; minutes: number } | null {
  if (!job.startedAt || !job.completedAt || !job.runnerClass || !job.runnerKind) return null;

  const seconds = Math.max(0, (job.completedAt.getTime() - job.startedAt.getTime()) / 1000);
  const minutes = Math.ceil(seconds / 60);
  return minutes > 0 ? { runnerClass: job.runnerClass, kind: job.runnerKind, minutes } : null;
}

function rateFor(
  rates: readonly CiMinuteRateInput[],
  runnerClass: string,
  kind: CiRunnerKind,
  periodEnd: Date,
): CiMinuteRateInput | null {
  return (
    rates
      .filter(
        (rate) =>
          rate.runnerClass === runnerClass &&
          rate.kind === kind &&
          rate.effectiveFrom.getTime() <= periodEnd.getTime(),
      )
      .sort((left, right) => right.effectiveFrom.getTime() - left.effectiveFrom.getTime())[0] ?? null
  );
}

/** Derives per-repository costs from raw jobs, configured rates and REPOSITORY mappings. */
export function deriveCiCosts(input: {
  provider: string;
  connectionId: string;
  jobs: readonly ProviderCiJob[];
  rates: readonly CiMinuteRateInput[];
  mappings: readonly ProjectMapping[];
  periodStart: Date;
  periodEnd: Date;
}): CiCostDerivation {
  const byRepository = new Map<
    string,
    { minutes: number; amounts: Map<string, { amount: Decimal; actuality: "derived" | "estimated" }> }
  >();
  let billableMinutes = 0;
  let unknownJobs = 0;
  let unknownRateJobs = 0;

  for (const job of input.jobs) {
    const computed = jobMinutes(job);
    if (!computed) {
      unknownJobs += 1;
      continue;
    }

    const rate = rateFor(input.rates, computed.runnerClass, computed.kind, input.periodEnd);
    const billable = rate
      ? computed.minutes * new Decimal(rate.factor.toString()).toNumber()
      : computed.minutes;
    if (!rate) unknownRateJobs += 1;
    billableMinutes += billable;

    const repo = byRepository.get(job.repository) ?? { minutes: 0, amounts: new Map() };
    repo.minutes += billable;

    if (rate) {
      const actuality = rate.kind === "SELF_HOSTED" ? ("estimated" as const) : ("derived" as const);
      const key = `${rate.currency}\n${actuality}`;
      const current = repo.amounts.get(key) ?? { amount: new Decimal(0), actuality };
      current.amount = current.amount.plus(
        new Decimal(rate.amountPerMinute.toString()).times(billable),
      );
      repo.amounts.set(key, current);
    }
    byRepository.set(job.repository, repo);
  }

  const periodKey = input.periodStart.toISOString().slice(0, 10);
  const entries = [...byRepository.entries()].flatMap(([repository, repo]) =>
    [...repo.amounts.entries()].flatMap(([key, { amount, actuality }]) => {
      const rounded = amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      // A zero amount cannot be a CostEntry; the usage remains stored.
      if (rounded.isZero()) return [];

      const currency = key.split("\n")[0];
      const resolution = resolveProject(input.mappings, {
        repository,
        labels: [],
        milestone: null,
        branch: null,
        paths: [],
      });

      return [
        {
          provider: input.provider,
          repository,
          projectId: resolution.status === "resolved" ? resolution.projectId : null,
          currency,
          amount: rounded,
          actuality,
          importKey: `ci-usage:${input.provider}:${input.connectionId}:${periodKey}:${repository}:${actuality}:${currency}`,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          billableMinutes: repo.minutes,
        },
      ];
    }),
  );

  return { entries, billableMinutes, unknownJobs, unknownRateJobs };
}

export type CiReconciliation =
  | { state: "reconciled" | "gap"; differenceMinutes: number }
  | { state: "not-authorised" | "no-billing" | "no-derived" | "error" };

/** Compares the provider's reported minutes with the derived billable minutes. */
export function reconcileCiUsage(
  billing: ProviderActionsBilling | null,
  derivedMinutes: number,
): CiReconciliation {
  if (!billing) return { state: "no-billing" };
  if (billing.state === "NOT_AUTHORISED") return { state: "not-authorised" };
  if (billing.state === "ERROR") return { state: "error" };
  if (derivedMinutes <= 0) return { state: "no-derived" };

  const paid = billing.paidMinutesUsed ?? billing.totalMinutesUsed;
  if (paid === null) return { state: "no-billing" };

  const difference = paid - derivedMinutes;
  return Math.abs(difference) < 0.01
    ? { state: "reconciled", differenceMinutes: 0 }
    : { state: "gap", differenceMinutes: difference };
}
