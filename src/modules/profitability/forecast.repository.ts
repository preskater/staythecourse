import Decimal from "decimal.js";
import { getPrisma } from "@/lib/db";
import { listAiSubscriptions } from "@/modules/ai-costs/subscription.repository";
import { listBusinessExpenses } from "@/modules/micro-business/repository";
import type {
  ForecastEstimateInput,
  ForecastInputs,
  ForecastOverrideInput,
  ForecastProject,
  ForecastSubscriptionInput,
} from "./forecast";
import { readProfitabilityInputs } from "./repository";

/**
 * What the forecast at completion (M15-02) reads, workspace-scoped: the projects,
 * the profitability inputs up to the as-of day, the manual estimates and overrides,
 * the subscription register and the recurring business expenses.
 *
 * Authorization is the caller's job (`forecast.service.ts`): the forecast exposes
 * internal costs.
 */

/** Upper bound per manual-record read: a truncated list would silently drop records. */
export const MAX_FORECAST_RECORDS = 1000;

export class ForecastInputTooLargeError extends Error {
  constructor() {
    super(`More than ${MAX_FORECAST_RECORDS} forecast records: narrow the period.`);
    this.name = "ForecastInputTooLargeError";
  }
}

const decimal = (value: Decimal.Value) => new Decimal(value.toString());

export async function readForecastInputs(
  workspaceId: string,
  asOf: Date,
): Promise<ForecastInputs> {
  const prisma = getPrisma();
  const [projects, profitability, estimateRows, overrideRows, subscriptions, businessExpenses] =
    await Promise.all([
      prisma.project.findMany({
        where: { workspaceId },
        select: { id: true, name: true, currency: true, endDate: true },
      }) as Promise<ForecastProject[]>,
      readProfitabilityInputs(workspaceId, { from: null, to: asOf }),
      prisma.projectEstimate.findMany({
        where: { workspaceId, recordedOn: { lte: asOf } },
        select: {
          id: true,
          projectId: true,
          currency: true,
          amount: true,
          rationale: true,
          recordedOn: true,
          createdBy: true,
          createdAt: true,
        },
        orderBy: [{ recordedOn: "desc" }, { createdAt: "desc" }, { id: "asc" }],
        take: MAX_FORECAST_RECORDS + 1,
      }),
      prisma.projectForecastOverride.findMany({
        where: { workspaceId, revokedAt: null, recordedOn: { lte: asOf } },
        select: {
          id: true,
          projectId: true,
          currency: true,
          amount: true,
          rationale: true,
          recordedOn: true,
          createdBy: true,
          createdAt: true,
          revokedAt: true,
          revokedBy: true,
        },
        orderBy: [{ recordedOn: "desc" }, { createdAt: "desc" }, { id: "asc" }],
        take: MAX_FORECAST_RECORDS + 1,
      }),
      listAiSubscriptions(workspaceId),
      listBusinessExpenses(workspaceId),
    ]);

  if (estimateRows.length > MAX_FORECAST_RECORDS || overrideRows.length > MAX_FORECAST_RECORDS) {
    throw new ForecastInputTooLargeError();
  }

  const estimates: ForecastEstimateInput[] = estimateRows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    currency: row.currency.trim(),
    amount: decimal(row.amount),
    rationale: row.rationale,
    recordedOn: row.recordedOn,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }));

  const overrides: ForecastOverrideInput[] = overrideRows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    currency: row.currency.trim(),
    amount: decimal(row.amount),
    rationale: row.rationale,
    recordedOn: row.recordedOn,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    revokedBy: row.revokedBy,
  }));

  const forecastSubscriptions: ForecastSubscriptionInput[] = subscriptions.map((subscription) => ({
    id: subscription.id,
    provider: subscription.provider,
    plan: subscription.plan,
    seats: subscription.seats,
    seatPrice: subscription.seatPrice,
    currency: subscription.currency,
    frequency: subscription.frequency,
    startDate: subscription.startDate,
    cancelledOn: subscription.cancelledOn,
  }));

  return {
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      currency: project.currency.trim(),
      endDate: project.endDate,
    })),
    revenueDocuments: profitability.revenueDocuments,
    costEntries: profitability.costEntries,
    estimates,
    overrides,
    subscriptions: forecastSubscriptions,
    businessExpenses,
  };
}

export type ProjectEstimateWriteInput = {
  workspaceId: string;
  projectId: string;
  currency: string;
  amount: Decimal;
  rationale: string;
  recordedOn: Date;
  createdBy: string;
};

export type ProjectForecastOverrideWriteInput = ProjectEstimateWriteInput;

/** Records a manual remaining-work estimate for a project of the workspace. */
export async function createProjectEstimate(
  input: ProjectEstimateWriteInput,
): Promise<{ id: string } | null> {
  const prisma = getPrisma();
  const project = await prisma.project.findFirst({
    where: { id: input.projectId, workspaceId: input.workspaceId },
    select: { id: true },
  });
  if (!project) return null;

  return prisma.projectEstimate.create({
    data: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      currency: input.currency,
      amount: input.amount,
      rationale: input.rationale,
      recordedOn: input.recordedOn,
      createdBy: input.createdBy,
    },
    select: { id: true },
  });
}

/** Records a manual override of the forecast-at-completion total for a project. */
export async function createProjectForecastOverride(
  input: ProjectForecastOverrideWriteInput,
): Promise<{ id: string } | null> {
  const prisma = getPrisma();
  const project = await prisma.project.findFirst({
    where: { id: input.projectId, workspaceId: input.workspaceId },
    select: { id: true },
  });
  if (!project) return null;

  return prisma.projectForecastOverride.create({
    data: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      currency: input.currency,
      amount: input.amount,
      rationale: input.rationale,
      recordedOn: input.recordedOn,
      createdBy: input.createdBy,
    },
    select: { id: true },
  });
}

/**
 * True when the workspace has at least one manual estimate. Lets the margin-risk
 * alert pass skip the full forecast read when nothing could overrun an estimate.
 */
export async function hasForecastEstimates(workspaceId: string): Promise<boolean> {
  const row = await getPrisma().projectEstimate.findFirst({
    where: { workspaceId },
    select: { id: true },
  });
  return row !== null;
}

/** Stamps an override as revoked; a foreign or already revoked row is "not found". */
export async function revokeProjectForecastOverride(input: {
  workspaceId: string;
  id: string;
  revokedBy: string;
  revokedAt: Date;
}): Promise<boolean> {
  const updated = await getPrisma().projectForecastOverride.updateMany({
    where: { id: input.id, workspaceId: input.workspaceId, revokedAt: null },
    data: { revokedAt: input.revokedAt, revokedBy: input.revokedBy },
  });

  return updated.count > 0;
}
