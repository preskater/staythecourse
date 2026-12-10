import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CiRepositoryResult } from "./adapter";
import type { ProviderCiRun } from "./domain";

type Row = Record<string, unknown>;

let storedRuns: Row[] = [];
let storedJobs: Row[] = [];
let billing: Row[] = [];
let usage: Row[] = [];
const NOW = new Date("2026-12-10T12:00:00.000Z");

const prisma = {
  ciRunSnapshot: {
    findMany: vi.fn(async ({ where }: { where: Row }) =>
      storedRuns.filter((row) => row.connectionId === where.connectionId),
    ),
    upsert: vi.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const key = where.connectionId_externalId as Row;
      const found = storedRuns.find(
        (row) => row.connectionId === key.connectionId && row.externalId === key.externalId,
      );
      if (found) {
        Object.assign(found, update);
        return { id: found.id };
      }
      const row = { id: `run-${storedRuns.length + 1}`, ...create };
      storedRuns.push(row);
      return { id: row.id };
    }),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  },
  ciJobSnapshot: {
    deleteMany: vi.fn(async ({ where }: { where: { runId: string } }) => {
      const before = storedJobs.length;
      storedJobs = storedJobs.filter((row) => row.runId !== where.runId);
      return { count: before - storedJobs.length };
    }),
    createMany: vi.fn(async ({ data }: { data: Row[] }) => {
      storedJobs.push(...data);
      return { count: data.length };
    }),
  },
  projectSnapshot: { updateMany: vi.fn(async () => ({ count: 1 })) },
  actionsBillingSnapshot: {
    upsert: vi.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const key = where.connectionId_periodStart_periodEnd as Row;
      const found = billing.find(
        (row) =>
          row.connectionId === key.connectionId &&
          (row.periodStart as Date).getTime() === (key.periodStart as Date).getTime() &&
          (row.periodEnd as Date).getTime() === (key.periodEnd as Date).getTime(),
      );
      if (found) {
        Object.assign(found, update);
        return found;
      }
      const row = { id: `billing-${billing.length + 1}`, ...create };
      billing.push(row);
      return row;
    }),
  },
  ciUsageSnapshot: {
    upsert: vi.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const key = where.connectionId_periodStart_periodEnd_scope as Row;
      const found = usage.find(
        (row) =>
          row.connectionId === key.connectionId &&
          (row.periodStart as Date).getTime() === (key.periodStart as Date).getTime() &&
          (row.periodEnd as Date).getTime() === (key.periodEnd as Date).getTime() &&
          row.scope === key.scope,
      );
      if (found) {
        Object.assign(found, update);
        return found;
      }
      const row = { id: `ci-usage-${usage.length + 1}`, ...create };
      usage.push(row);
      return row;
    }),
  },
  actionsUsageSnapshot: {
    deleteMany: vi.fn(async ({ where }: { where: Row }) => {
      const before = usage.length;
      usage = usage.filter(
        (row) =>
          !(
            row.connectionId === where.connectionId &&
            (row.periodStart as Date).getTime() === (where.periodStart as Date).getTime() &&
            (row.periodEnd as Date).getTime() === (where.periodEnd as Date).getTime()
          ),
      );
      return { count: before - usage.length };
    }),
    createMany: vi.fn(async ({ data }: { data: Row[] }) => {
      usage.push(...data);
      return { count: data.length };
    }),
  },
  $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(prisma)),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { saveCiBilling, saveCiQuota, saveCiRuns } = await import("./repository");

function run(overrides: Partial<ProviderCiRun> = {}): ProviderCiRun {
  return {
    externalId: "run-1",
    repository: "acme/api",
    workflowName: "CI",
    branch: "main",
    status: "completed",
    conclusion: "success",
    url: "https://github.example/acme/api/actions/runs/1",
    runAttempt: 1,
    event: "push",
    startedAt: new Date("2026-12-10T09:00:00Z"),
    updatedAt: new Date("2026-12-10T09:05:00Z"),
    ...overrides,
  };
}

const result = (runs: ProviderCiRun[]): CiRepositoryResult[] => [
  { repository: "acme/api", read: true, runs },
];

beforeEach(() => {
  storedRuns = [];
  storedJobs = [];
  billing = [];
  usage = [];
  vi.clearAllMocks();
});

describe("saveCiRuns jobs (M14-04)", () => {
  it("leaves stored jobs alone when the list was not read", async () => {
    await saveCiRuns({
      connectionId: "connection-1",
      provider: "GITHUB",
      results: result([run()]),
      trackedRepositories: ["acme/api"],
      fetchedAt: NOW,
    });

    expect(prisma.ciJobSnapshot.deleteMany).not.toHaveBeenCalled();
    expect(prisma.ciJobSnapshot.createMany).not.toHaveBeenCalled();
  });

  it("clears jobs when the list was read empty and replaces them when read", async () => {
    await saveCiRuns({
      connectionId: "connection-1",
      provider: "GITHUB",
      results: result([run({ jobs: [] })]),
      trackedRepositories: ["acme/api"],
      fetchedAt: NOW,
    });
    expect(prisma.ciJobSnapshot.deleteMany).toHaveBeenCalledWith({ where: { runId: "run-1" } });

    await saveCiRuns({
      connectionId: "connection-1",
      provider: "GITHUB",
      results: result([
        run({
          jobs: [
            {
              externalId: "job-1",
              runExternalId: "run-1",
              repository: "acme/api",
              name: "test",
              status: "completed",
              conclusion: "success",
              runnerLabels: ["ubuntu-latest"],
              runnerClass: "UBUNTU",
              runnerKind: "SHARED",
              runAttempt: 1,
              startedAt: new Date("2026-12-10T09:00:00Z"),
              completedAt: new Date("2026-12-10T09:01:00Z"),
            },
          ],
        }),
      ]),
      trackedRepositories: ["acme/api"],
      fetchedAt: NOW,
    });

    expect(storedJobs).toEqual([
      expect.objectContaining({
        runId: "run-1",
        externalId: "job-1",
        repository: "acme/api",
        runnerLabels: ["ubuntu-latest"],
      }),
    ]);
  });
});

describe("saveCiBilling (M14-04)", () => {
  const period = {
    periodStart: new Date("2026-12-01T00:00:00Z"),
    periodEnd: new Date("2027-01-01T00:00:00Z"),
  };

  it("upserts the period and replaces its usage rows", async () => {
    await saveCiBilling({
      connectionId: "connection-1",
      provider: "GITHUB",
      billing: {
        ...period,
        state: "OK",
        totalMinutesUsed: 120,
        includedMinutes: 100,
        paidMinutesUsed: 20,
        minutesBreakdown: { UBUNTU: 120 },
        spendingLimitMinutes: null,
        currency: "USD",
      },
      usage: [{ repository: "acme/api", os: "UBUNTU", minutes: 40, netAmount: 0.32, currency: "USD" }],
      fetchedAt: NOW,
    });

    expect(billing).toHaveLength(1);
    expect(billing[0]).toMatchObject({ state: "OK", totalMinutesUsed: "120.00" });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ repository: "acme/api", os: "UBUNTU", minutes: "40.00" });

    await saveCiBilling({
      connectionId: "connection-1",
      provider: "GITHUB",
      billing: {
        ...period,
        state: "OK",
        totalMinutesUsed: 121,
        includedMinutes: 100,
        paidMinutesUsed: 21,
        minutesBreakdown: { UBUNTU: 121 },
        spendingLimitMinutes: null,
        currency: "USD",
      },
      usage: [],
      fetchedAt: NOW,
    });

    expect(billing).toHaveLength(1);
    expect(billing[0]).toMatchObject({ totalMinutesUsed: "121.00" });
    expect(usage).toEqual([]);
  });

  it("stores NOT_AUTHORISED as a row, never as zero usage", async () => {
    await saveCiBilling({
      connectionId: "connection-1",
      provider: "GITHUB",
      billing: {
        ...period,
        state: "NOT_AUTHORISED",
        totalMinutesUsed: null,
        includedMinutes: null,
        paidMinutesUsed: null,
        minutesBreakdown: null,
        spendingLimitMinutes: null,
        currency: "USD",
      },
      usage: [],
      fetchedAt: NOW,
    });

    expect(billing[0]).toMatchObject({ state: "NOT_AUTHORISED", totalMinutesUsed: null });
  });
});

describe("saveCiQuota (M14-05)", () => {
  const period = {
    periodStart: new Date("2026-12-01T00:00:00Z"),
    periodEnd: new Date("2027-01-01T00:00:00Z"),
  };

  it("stores provider minutes for the namespace period", async () => {
    await saveCiQuota({
      connectionId: "connection-1",
      provider: "GITLAB",
      quota: { ...period, state: "OK", minutesUsed: 120, purchasedMinutes: 200, currency: "USD" },
      fetchedAt: NOW,
    });

    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      scope: "NAMESPACE",
      state: "OK",
      minutesUsed: "120.00",
      purchasedMinutes: "200.00",
    });
  });

  it("keeps NOT_AUTHORISED explicit, with no minutes", async () => {
    await saveCiQuota({
      connectionId: "connection-1",
      provider: "GITLAB",
      quota: { ...period, state: "NOT_AUTHORISED", minutesUsed: null, purchasedMinutes: null, currency: "USD" },
      fetchedAt: NOW,
    });

    expect(usage[0]).toMatchObject({ state: "NOT_AUTHORISED", minutesUsed: null });
  });
});
