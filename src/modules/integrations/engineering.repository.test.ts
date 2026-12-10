import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

let ledgerRows: Row[] = [];
let jobRows: Row[] = [];
let timeRows: Row[] = [];
let rateRows: Row[] = [];
let ciRates: Row[] = [];
let acceptedRows: Row[] = [];
let signalRows: Row[] = [];

const prisma = {
  costEntry: {
    findMany: vi.fn(async ({ where }: { where: Row }) =>
      where.workspaceId === "ws-1" ? ledgerRows : [],
    ),
  },
  ciJobSnapshot: {
    findMany: vi.fn(async () => jobRows),
  },
  deploymentSnapshot: { count: vi.fn(async () => 2) },
  ciMinuteRate: { findMany: vi.fn(async () => ciRates) },
  timeEntry: { findMany: vi.fn(async () => timeRows) },
  internalCostRate: { findMany: vi.fn(async () => rateRows) },
  agentRun: { findMany: vi.fn(async () => acceptedRows) },
  agentRunSignal: { findMany: vi.fn(async () => signalRows) },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { readEngineeringInputs } = await import("./engineering.repository");

beforeEach(() => {
  ledgerRows = [];
  jobRows = [];
  timeRows = [];
  rateRows = [];
  ciRates = [];
  acceptedRows = [];
  signalRows = [];
  vi.clearAllMocks();
});

describe("readEngineeringInputs", () => {
  it("reads the month and skips labour entirely without permission", async () => {
    ledgerRows = [
      {
        id: "entry-1",
        amount: "10.00",
        currency: "EUR",
        tags: [],
        sourceProvider: null,
        importKey: null,
      },
    ];

    const inputs = await readEngineeringInputs("ws-1", "2026-12", {
      includeLabour: false,
      includeAgents: false,
    });

    expect(inputs.ledger).toHaveLength(1);
    expect(inputs.labour).toBeNull();
    expect(inputs.deployments).toBe(2);
    expect(prisma.timeEntry.findMany).not.toHaveBeenCalled();
    expect(prisma.costEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: "ws-1" }) }),
    );
  });

  it("reads labour and agents only when requested", async () => {
    timeRows = [{ spentOn: new Date("2026-12-01T00:00:00Z"), durationMinutes: 60 }];
    rateRows = [{ year: 2026, month: 12, hourlyRate: "60.00", currency: "EUR" }];
    acceptedRows = [{ outcome: "ACCEPTED", costs: [] }];
    signalRows = [{ kind: "DEFECT", url: "https://example.test/1", runId: "run-1", run: { costs: [] } }];
    ciRates = [
      {
        connectionId: "connection-1",
        runnerClass: "UBUNTU",
        kind: "SHARED",
        amountPerMinute: "0.01",
        factor: "1.00",
        currency: "USD",
        effectiveFrom: new Date("2026-01-01T00:00:00Z"),
      },
    ];

    const inputs = await readEngineeringInputs("ws-1", "2026-12", {
      includeLabour: true,
      includeAgents: true,
    });

    expect(inputs.labour?.entries).toEqual([
      { spentOn: new Date("2026-12-01T00:00:00Z"), minutes: 60 },
    ]);
    expect(inputs.labour?.rates[0].hourlyRate).toBe("60.00");
    expect(inputs.acceptedRuns).toHaveLength(1);
    expect(inputs.reworkSignals).toHaveLength(1);
    expect(inputs.ciRates[0]).toMatchObject({ connectionId: "connection-1", runnerClass: "UBUNTU" });
  });

  it("reports truncation when a read reaches its bound", async () => {
    ledgerRows = Array.from({ length: 10_001 }, (_, index) => ({
      id: `entry-${index}`,
      amount: "1.00",
      currency: "EUR",
      tags: [],
      sourceProvider: null,
      importKey: null,
    }));

    const inputs = await readEngineeringInputs("ws-1", "2026-12", {
      includeLabour: false,
      includeAgents: false,
    });

    expect(inputs.truncated).toBe(true);
    expect(inputs.ledger).toHaveLength(10_000);
  });
});
