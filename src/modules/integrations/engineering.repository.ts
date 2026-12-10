import { getPrisma } from "@/lib/db";
import { monthRange } from "@/lib/dates";
import type { CiMinuteRateInput } from "./actions-costs";
import type {
  AcceptedRunInput,
  EngineeringCiJob,
  EngineeringReport,
  InternalRateInput,
  LabourEntryInput,
  LedgerEntryInput,
  ReworkSignalInput,
} from "./engineering";
import { buildEngineeringReport } from "./engineering";
import type { CiRunnerKind } from "./domain";

/**
 * Read side of the engineering cost dashboard (M14-07). Workspace-scoped and bounded
 * to one calendar month.
 *
 * Labour inputs are read only when the caller holds `read-internal-rates`; for other
 * roles the query is never made and the report carries the hidden state.
 */

const MAX_LEDGER_ROWS = 10_000;
const MAX_CI_JOBS = 5_000;
const MAX_AGENT_ROWS = 1_000;

export type EngineeringInputs = {
  ledger: LedgerEntryInput[];
  labour: { entries: LabourEntryInput[]; rates: InternalRateInput[] } | null;
  ciJobs: EngineeringCiJob[];
  ciRates: CiMinuteRateInput[];
  deployments: number;
  acceptedRuns: AcceptedRunInput[];
  reworkSignals: ReworkSignalInput[];
  truncated: boolean;
};

export async function readEngineeringInputs(
  workspaceId: string,
  monthKey: string,
  options: { includeLabour: boolean; includeAgents: boolean },
): Promise<EngineeringInputs> {
  const month = monthRange(
    Number(monthKey.slice(0, 4)),
    Number(monthKey.slice(5, 7)),
  );
  const prisma = getPrisma();

  const [ledgerRows, ciJobRows, deployments, ciRateRows, labour, agents] =
    await Promise.all([
      prisma.costEntry.findMany({
        where: {
          workspaceId,
          periodStart: { gte: month.start, lt: month.end },
        },
        orderBy: [{ periodStart: "desc" }, { id: "asc" }],
        take: MAX_LEDGER_ROWS + 1,
        select: {
          id: true,
          amount: true,
          currency: true,
          tags: true,
          sourceProvider: true,
          importKey: true,
        },
      }),
      prisma.ciJobSnapshot.findMany({
        where: {
          connection: { workspaceId },
          startedAt: { gte: month.start, lt: month.end },
        },
        orderBy: [{ startedAt: "asc" }, { id: "asc" }],
        take: MAX_CI_JOBS + 1,
        select: {
          connectionId: true,
          conclusion: true,
          runAttempt: true,
          runnerClass: true,
          runnerKind: true,
          startedAt: true,
          completedAt: true,
        },
      }),
      prisma.deploymentSnapshot.count({
        where: {
          connection: { workspaceId },
          deployedAt: { gte: month.start, lt: month.end },
        },
      }),
      prisma.ciMinuteRate.findMany({
        where: { workspaceId },
        select: {
          connectionId: true,
          runnerClass: true,
          kind: true,
          amountPerMinute: true,
          factor: true,
          currency: true,
          effectiveFrom: true,
        },
      }),
      options.includeLabour
        ? Promise.all([
            prisma.timeEntry.findMany({
              where: {
                workspaceId,
                spentOn: { gte: month.start, lt: month.end },
              },
              take: MAX_LEDGER_ROWS + 1,
              select: { spentOn: true, durationMinutes: true },
            }),
            prisma.internalCostRate.findMany({
              where: { workspaceId, year: month.year, month: month.month },
              select: { year: true, month: true, hourlyRate: true, currency: true },
            }),
          ])
        : Promise.resolve(null),
      options.includeAgents
        ? Promise.all([
            prisma.agentRun.findMany({
              where: {
                workspaceId,
                createdAt: { gte: month.start, lt: month.end },
                outcome: "ACCEPTED",
              },
              take: MAX_AGENT_ROWS + 1,
              select: {
                outcome: true,
                costs: { select: { costEntry: { select: { amount: true, currency: true } } } },
              },
            }),
            prisma.agentRunSignal.findMany({
              where: {
                run: { workspaceId },
                createdAt: { gte: month.start, lt: month.end },
                kind: { in: ["DEFECT", "REVERT", "ROLLBACK"] },
              },
              take: MAX_AGENT_ROWS + 1,
              select: {
                kind: true,
                url: true,
                runId: true,
                run: {
                  select: {
                    costs: { select: { costEntry: { select: { amount: true, currency: true } } } },
                  },
                },
              },
            }),
          ])
        : Promise.resolve(null),
    ]);

  const truncated =
    ledgerRows.length > MAX_LEDGER_ROWS ||
    ciJobRows.length > MAX_CI_JOBS ||
    (labour?.[0].length ?? 0) > MAX_LEDGER_ROWS ||
    (agents?.[0].length ?? 0) > MAX_AGENT_ROWS ||
    (agents?.[1].length ?? 0) > MAX_AGENT_ROWS;

  const ciJobs: EngineeringCiJob[] = ciJobRows.slice(0, MAX_CI_JOBS).map((row) => ({
    connectionId: row.connectionId,
    externalId: "",
    runExternalId: "",
    repository: "",
    name: "",
    status: "",
    conclusion: row.conclusion,
    runnerLabels: [],
    runnerClass: row.runnerClass,
    runnerKind: row.runnerKind as CiRunnerKind | null,
    runAttempt: row.runAttempt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
  }));

  const agentsInput = agents
    ? {
        acceptedRuns: agents[0].slice(0, MAX_AGENT_ROWS).map((row) => ({
          outcome: row.outcome,
          costs: row.costs.map(({ costEntry }) => ({
            amount: costEntry.amount,
            currency: costEntry.currency,
          })),
        })),
        reworkSignals: agents[1].slice(0, MAX_AGENT_ROWS).map((row) => ({
          kind: row.kind,
          url: row.url,
          runId: row.runId,
          runCosts: row.run.costs.map(({ costEntry }) => ({
            amount: costEntry.amount,
            currency: costEntry.currency,
          })),
        })),
      }
    : { acceptedRuns: [], reworkSignals: [] };

  return {
    ledger: ledgerRows.slice(0, MAX_LEDGER_ROWS).map((row) => ({
      id: row.id,
      amount: row.amount,
      currency: row.currency,
      tags: row.tags,
      sourceProvider: row.sourceProvider,
      importKey: row.importKey,
    })),
    labour: labour
      ? {
          entries: labour[0].slice(0, MAX_LEDGER_ROWS).map((row) => ({
            spentOn: row.spentOn,
            minutes: row.durationMinutes,
          })),
          rates: labour[1].map((row) => ({
            year: row.year,
            month: row.month,
            hourlyRate: row.hourlyRate,
            currency: row.currency,
          })),
        }
      : null,
    ciJobs,
    ciRates: ciRateRows.map((row) => ({
      connectionId: row.connectionId,
      runnerClass: row.runnerClass,
      kind: row.kind as CiRunnerKind,
      amountPerMinute: row.amountPerMinute,
      factor: row.factor,
      currency: row.currency,
      effectiveFrom: row.effectiveFrom,
    })),
    deployments,
    acceptedRuns: agentsInput.acceptedRuns,
    reworkSignals: agentsInput.reworkSignals,
    truncated,
  };
}

export async function readEngineeringReport(
  workspaceId: string,
  monthKey: string,
  options: { includeLabour: boolean; includeAgents: boolean },
): Promise<EngineeringReport> {
  const inputs = await readEngineeringInputs(workspaceId, monthKey, options);
  return buildEngineeringReport({
    monthKey,
    ledger: inputs.ledger,
    labour: inputs.labour,
    ciJobs: inputs.ciJobs,
    ciRates: inputs.ciRates,
    deployments: inputs.deployments,
    acceptedRuns: inputs.acceptedRuns,
    reworkSignals: inputs.reworkSignals,
    truncated: inputs.truncated,
  });
}
