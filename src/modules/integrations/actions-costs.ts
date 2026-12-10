import Decimal from "decimal.js";
import { resolveProject, type ProjectMapping } from "@/modules/micro-business/mapping";
import type { ProviderActionsBilling, ProviderCiJob } from "./domain";

/**
 * GitHub Actions usage and derived costs (M14-04). Pure, no I/O.
 *
 * Minutes are derived from job durations because GitHub does not report per-repo
 * usage everywhere. Each job is rounded up to the minute, then multiplied by the
 * provider's operating-system factor (Linux 1, Windows 2, macOS 10), matching how
 * Actions bills. A job without a runner OS or without both timestamps contributes
 * nothing and is counted as unknown.
 *
 * Rates are configured, never hardcoded: without a matching rate the usage is still
 * stored, but no amount is invented. Derived costs are `DERIVED`, never `OBSERVED`.
 *
 * Reconciliation compares the provider's paid minutes for the period with the
 * derived billable minutes. The provider total covers the whole organisation while
 * the jobs cover the bounded tracked selection, so a positive gap is expected and is
 * reported, never forced to zero.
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

const OS_FACTORS: Record<CiOperatingSystem, number> = { UBUNTU: 1, WINDOWS: 2, MACOS: 10 };

export type CiMinuteRateInput = {
  os: string;
  amountPerMinute: Decimal.Value;
  currency: string;
  effectiveFrom: Date;
};

export type DerivedActionsCost = {
  repository: string;
  projectId: string | null;
  currency: string;
  amount: Decimal;
  importKey: string;
  periodStart: Date;
  periodEnd: Date;
  billableMinutes: number;
};

export type ActionsCostDerivation = {
  entries: DerivedActionsCost[];
  billableMinutes: number;
  unknownJobs: number;
};

/** Operating system from runner labels; `null` when no known OS is present. */
export function ciOperatingSystem(labels: readonly string[]): CiOperatingSystem | null {
  const text = labels.join(" ").toLowerCase();
  if (text.includes("windows")) return "WINDOWS";
  if (text.includes("macos") || text.includes("mac")) return "MACOS";
  if (text.includes("ubuntu") || text.includes("linux")) return "UBUNTU";
  return null;
}

function jobMinutes(job: ProviderCiJob): { os: CiOperatingSystem; minutes: number } | null {
  if (!job.startedAt || !job.completedAt) return null;
  const os = ciOperatingSystem(job.runnerLabels);
  if (!os) return null;

  const seconds = Math.max(0, (job.completedAt.getTime() - job.startedAt.getTime()) / 1000);
  const minutes = Math.ceil(seconds / 60);
  return minutes > 0 ? { os, minutes: minutes * OS_FACTORS[os] } : null;
}

function rateFor(
  rates: readonly CiMinuteRateInput[],
  os: CiOperatingSystem,
  periodEnd: Date,
): CiMinuteRateInput | null {
  return (
    rates
      .filter((rate) => rate.os === os && rate.effectiveFrom.getTime() <= periodEnd.getTime())
      .sort((left, right) => right.effectiveFrom.getTime() - left.effectiveFrom.getTime())[0] ?? null
  );
}

/** Derives per-repository costs from raw jobs, configured rates and REPOSITORY mappings. */
export function deriveActionsCosts(input: {
  connectionId: string;
  jobs: readonly ProviderCiJob[];
  rates: readonly CiMinuteRateInput[];
  mappings: readonly ProjectMapping[];
  periodStart: Date;
  periodEnd: Date;
}): ActionsCostDerivation {
  const byRepository = new Map<string, { minutes: number; amounts: Map<string, Decimal> }>();
  let billableMinutes = 0;
  let unknownJobs = 0;

  for (const job of input.jobs) {
    const computed = jobMinutes(job);
    if (!computed) {
      unknownJobs += 1;
      continue;
    }

    billableMinutes += computed.minutes;
    const repo = byRepository.get(job.repository) ?? { minutes: 0, amounts: new Map<string, Decimal>() };
    repo.minutes += computed.minutes;

    const rate = rateFor(input.rates, computed.os, input.periodEnd);
    if (rate) {
      const amount = new Decimal(rate.amountPerMinute.toString()).times(computed.minutes);
      repo.amounts.set(rate.currency, (repo.amounts.get(rate.currency) ?? new Decimal(0)).plus(amount));
    }
    byRepository.set(job.repository, repo);
  }

  const periodKey = input.periodStart.toISOString().slice(0, 10);
  const entries = [...byRepository.entries()].flatMap(([repository, repo]) =>
    [...repo.amounts.entries()].flatMap(([currency, amount]) => {
      const rounded = amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      // A zero amount cannot be a CostEntry; the usage remains stored.
      if (rounded.isZero()) return [];

      const resolution = resolveProject(input.mappings, {
        repository,
        labels: [],
        milestone: null,
        branch: null,
        paths: [],
      });

      return [
        {
          repository,
          projectId: resolution.status === "resolved" ? resolution.projectId : null,
          currency,
          amount: rounded,
          importKey: `actions-usage:${input.connectionId}:${periodKey}:${repository}:${currency}`,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          billableMinutes: repo.minutes,
        },
      ];
    }),
  );

  return { entries, billableMinutes, unknownJobs };
}

export type ActionsReconciliation =
  | { state: "reconciled" | "gap"; differenceMinutes: number }
  | { state: "not-authorised" | "no-billing" | "no-derived" | "error" };

/** Compares the provider's paid minutes with the derived billable minutes. */
export function reconcileActionsBilling(
  billing: ProviderActionsBilling | null,
  derivedMinutes: number,
): ActionsReconciliation {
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
