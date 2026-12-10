import Decimal from "decimal.js";
import { getPrisma } from "@/lib/db";
import { assertCurrency } from "@/lib/money";
import { entryData } from "@/modules/ai-costs/repository";
import { validateCostEntryInput } from "@/modules/ai-costs/ledger";
import { normalizeCostDimensions, toCostDimensionColumns } from "@/modules/ai-costs/dimensions";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { listProjectMappings } from "@/modules/micro-business/mapping.repository";
import type { ProjectMapping } from "@/modules/micro-business/mapping";
import type { CiMinuteRateInput, DerivedCiCost } from "./actions-costs";
import { CI_RUNNER_KINDS, type CiRunnerKind } from "./domain";

/**
 * Persistence for the M14-04 rate configuration and derived costs.
 *
 * Rates are workspace-scoped configuration; a missing rate means the cost is unknown,
 * never zero. Derived entries are DRAFT, `DERIVED` and keyed by a deterministic
 * `importKey`, so a re-sync updates the amount instead of duplicating the entry.
 * Finalized entries are never overwritten.
 */

export const MAX_CI_RATE_DECIMALS = 6;
const MAX_RUNNER_CLASS_LENGTH = 64;

export class InvalidCiRateError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`Invalid CI minute rate ${field}: ${reason}`);
    this.name = "InvalidCiRateError";
  }
}

export type CiMinuteRateRecord = CiMinuteRateInput & { id: string };

function runnerClass(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidCiRateError("runnerClass", "expected a non-empty class");
  }
  const text = value.trim();
  if (text.length > MAX_RUNNER_CLASS_LENGTH) {
    throw new InvalidCiRateError("runnerClass", `at most ${MAX_RUNNER_CLASS_LENGTH} characters`);
  }
  return text;
}

function runnerKind(value: unknown): CiRunnerKind {
  if (typeof value !== "string" || !(CI_RUNNER_KINDS as readonly string[]).includes(value)) {
    throw new InvalidCiRateError("kind", `expected one of ${CI_RUNNER_KINDS.join(", ")}`);
  }
  return value as CiRunnerKind;
}

function factorValue(value: unknown): Decimal {
  let factor: Decimal;
  try {
    factor = new Decimal(value instanceof Decimal ? value : String(value));
  } catch {
    throw new InvalidCiRateError("factor", "expected a positive number");
  }
  if (!factor.isFinite() || factor.lessThanOrEqualTo(0)) {
    throw new InvalidCiRateError("factor", "expected a positive number");
  }
  if (factor.decimalPlaces() > 2) {
    throw new InvalidCiRateError("factor", "at most two decimals");
  }
  return factor;
}

function rateAmount(value: unknown): Decimal {
  let amount: Decimal;
  try {
    amount = new Decimal(value instanceof Decimal ? value : String(value));
  } catch {
    throw new InvalidCiRateError("amountPerMinute", "expected a positive number");
  }
  if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) {
    throw new InvalidCiRateError("amountPerMinute", "expected a positive number");
  }
  if (amount.decimalPlaces() > MAX_CI_RATE_DECIMALS) {
    throw new InvalidCiRateError("amountPerMinute", `at most ${MAX_CI_RATE_DECIMALS} decimals`);
  }
  return amount;
}

function effectiveDay(value: unknown): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidCiRateError("effectiveFrom", "expected a date");
  }
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

export async function listCiMinuteRates(
  workspaceId: string,
  connectionId: string,
): Promise<CiMinuteRateRecord[]> {
  const rows = await getPrisma().ciMinuteRate.findMany({
    where: { workspaceId, connectionId },
    orderBy: [{ runnerClass: "asc" }, { kind: "asc" }, { effectiveFrom: "desc" }],
    select: {
      id: true,
      runnerClass: true,
      kind: true,
      amountPerMinute: true,
      factor: true,
      currency: true,
      effectiveFrom: true,
    },
  });

  return rows.map((row) => ({
    id: row.id,
    runnerClass: row.runnerClass,
    kind: row.kind as CiRunnerKind,
    amountPerMinute: new Decimal(row.amountPerMinute.toString()),
    factor: new Decimal(row.factor.toString()),
    currency: row.currency,
    effectiveFrom: row.effectiveFrom,
  }));
}

/** Rates and the workspace's repository-to-project mappings, as derivation needs them. */
export async function readCiCostInputs(
  workspaceId: string,
  connectionId: string,
): Promise<{ rates: CiMinuteRateRecord[]; mappings: ProjectMapping[] }> {
  const [rates, mappings] = await Promise.all([
    listCiMinuteRates(workspaceId, connectionId),
    listProjectMappings(workspaceId),
  ]);
  return { rates, mappings };
}

/** Creates or replaces one OS rate for a connection. */
export async function saveCiMinuteRate(
  workspaceId: string,
  actorId: string,
  connectionId: string,
  input: {
    runnerClass: unknown;
    kind: unknown;
    amountPerMinute: unknown;
    factor: unknown;
    currency: unknown;
    effectiveFrom: unknown;
  },
): Promise<CiMinuteRateRecord> {
  const runnerClassValue = runnerClass(input.runnerClass);
  const kind = runnerKind(input.kind);
  const amountPerMinute = rateAmount(input.amountPerMinute);
  const factor = factorValue(input.factor);
  const currency = assertCurrency(String(input.currency ?? ""));
  const effectiveFrom = effectiveDay(input.effectiveFrom);

  const prisma = getPrisma();
  const [connection, member] = await Promise.all([
    prisma.integrationConnection.findFirst({
      where: { id: connectionId, workspaceId },
      select: { id: true, provider: true },
    }),
    prisma.workspaceMember.findFirst({
      where: { workspaceId, userId: actorId },
      select: { id: true },
    }),
  ]);
  if (!connection) throw new InvalidCiRateError("connectionId", "not found in this workspace");
  if (!member) throw new InvalidCiRateError("actorId", "is not a member of this workspace");

  const row = await prisma.ciMinuteRate.upsert({
    where: {
      connectionId_runnerClass_kind_effectiveFrom: {
        connectionId,
        runnerClass: runnerClassValue,
        kind,
        effectiveFrom,
      },
    },
    create: {
      workspaceId,
      connectionId,
      provider: connection.provider,
      runnerClass: runnerClassValue,
      kind,
      amountPerMinute: amountPerMinute.toFixed(MAX_CI_RATE_DECIMALS),
      factor: factor.toFixed(2),
      currency,
      effectiveFrom,
    },
    update: {
      amountPerMinute: amountPerMinute.toFixed(MAX_CI_RATE_DECIMALS),
      factor: factor.toFixed(2),
      currency,
    },
    select: {
      id: true,
      runnerClass: true,
      kind: true,
      amountPerMinute: true,
      factor: true,
      currency: true,
      effectiveFrom: true,
    },
  });

  await recordAuditEventSafely({
    workspaceId,
    actorId,
    action: "ci_rate.write",
    entityType: "CI_RATE",
    entityId: connectionId,
    outcome: "SUCCESS",
    metadata: { runnerClass: runnerClassValue, kind, currency },
  });

  return {
    id: row.id,
    runnerClass: row.runnerClass,
    kind: row.kind as CiRunnerKind,
    amountPerMinute: new Decimal(row.amountPerMinute.toString()),
    factor: new Decimal(row.factor.toString()),
    currency: row.currency,
    effectiveFrom: row.effectiveFrom,
  };
}

/**
 * Creates or refreshes the DRAFT derived entries. Finalized entries are history and
 * are never overwritten; a finalized count is returned so the caller can report it.
 */
export async function saveDerivedCiCosts(
  workspaceId: string,
  entries: readonly DerivedCiCost[],
  fetchedAt: Date,
): Promise<{ created: number; updated: number; skipped: number }> {
  const prisma = getPrisma();
  let created = 0;
  let updated = 0;
  let skipped = 0;

  for (const entry of entries) {
    const existing = await prisma.costEntry.findFirst({
      where: { workspaceId, importKey: entry.importKey },
      select: { id: true, status: true },
    });

    if (existing) {
      if (existing.status === "FINALIZED") {
        skipped += 1;
        continue;
      }
      const dimensions = normalizeCostDimensions({
        repository: entry.repository,
        projectId: entry.projectId,
      });
      await prisma.costEntry.update({
        where: { id: existing.id },
        data: {
          amount: entry.amount.toFixed(2),
          currency: assertCurrency(entry.currency),
          periodStart: entry.periodStart,
          periodEnd: entry.periodEnd,
          ...toCostDimensionColumns(dimensions),
        },
      });
      updated += 1;
      continue;
    }

    const validated = validateCostEntryInput({
      amount: entry.amount,
      currency: entry.currency,
      actuality: entry.actuality,
      source: {
        kind: "provider",
        provider: entry.provider.toLowerCase(),
        externalId: entry.importKey,
        capturedAt: fetchedAt,
      },
      periodStart: entry.periodStart,
      periodEnd: entry.periodEnd,
      dimensions: { repository: entry.repository, projectId: entry.projectId },
    });
    await prisma.costEntry.create({
      data: {
        workspaceId,
        ...entryData(validated),
        importKey: entry.importKey,
        status: "DRAFT",
      },
    });
    created += 1;
  }

  return { created, updated, skipped };
}
