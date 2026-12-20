import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import { MAX_METRIC_RUNS } from "./metrics";

const agentRunSignal = { findMany: vi.fn() };
const costEntry = { findMany: vi.fn() };
const agentRun = { findMany: vi.fn() };

vi.mock("@/lib/db", () => ({ getPrisma: () => ({ agentRunSignal, costEntry, agentRun }) }));

const {
  MAX_ALERT_LEDGER_ROWS,
  MAX_ALERT_SIGNALS,
  readAcceptanceByMonth,
  readAiCostByMonth,
  readReworkSignalCounts,
} = await import("./alerts.repository");

const AS_OF = parseDateOnly("2026-06-30");
const TZ = "Europe/Paris";

beforeEach(() => {
  vi.clearAllMocks();
  agentRunSignal.findMany.mockResolvedValue([]);
  costEntry.findMany.mockResolvedValue([]);
  agentRun.findMany.mockResolvedValue([]);
});

describe("readReworkSignalCounts", () => {
  it("counts distinct signals per calendar month in the workspace time zone", async () => {
    agentRunSignal.findMany.mockResolvedValue([
      { kind: "DEFECT", url: "https://example.test/1", createdAt: new Date("2026-05-10T10:00:00.000Z") },
      // Duplicate in the same month: counted once.
      { kind: "DEFECT", url: "https://example.test/1", createdAt: new Date("2026-05-11T10:00:00.000Z") },
      { kind: "REVERT", url: "https://example.test/2", createdAt: new Date("2026-05-20T10:00:00.000Z") },
      { kind: "DEFECT", url: "https://example.test/1", createdAt: new Date("2026-06-02T10:00:00.000Z") },
      { kind: "DEFECT", url: "https://example.test/3", createdAt: new Date("2026-06-15T10:00:00.000Z") },
      // 31 May is past the same elapsed day (30) of the previous month: excluded.
      { kind: "DEFECT", url: "https://example.test/5", createdAt: new Date("2026-05-31T10:00:00.000Z") },
      // 23:30 UTC on 30 June is 1 July in Paris: not in either month.
      { kind: "DEFECT", url: "https://example.test/4", createdAt: new Date("2026-06-30T23:30:00.000Z") },
    ]);

    const counts = await readReworkSignalCounts("ws-1", { asOf: AS_OF, timeZone: TZ });

    expect(counts).toEqual({ current: 2, previous: 2 });
    expect(agentRunSignal.findMany.mock.calls[0][0].where).toEqual({
      run: { workspaceId: "ws-1" },
      createdAt: {
        gte: new Date("2026-04-29T00:00:00.000Z"),
        lt: new Date("2026-07-03T00:00:00.000Z"),
      },
    });
    expect(agentRunSignal.findMany.mock.calls[0][0].take).toBe(MAX_ALERT_SIGNALS + 1);
  });

  it("returns null (quiet) when the signal read hits its bound", async () => {
    agentRunSignal.findMany.mockResolvedValue(
      Array.from({ length: MAX_ALERT_SIGNALS + 1 }, () => ({
        kind: "DEFECT",
        url: "https://example.test",
        createdAt: new Date("2026-06-01T10:00:00.000Z"),
      })),
    );
    expect(await readReworkSignalCounts("ws-1", { asOf: AS_OF, timeZone: TZ })).toBeNull();
  });
});

describe("readAiCostByMonth", () => {
  it("sums AI-classified ledger entries per currency and month, workspace-scoped", async () => {
    costEntry.findMany.mockResolvedValue([
      // AI provider in the previous month.
      { amount: new Decimal("100.00"), currency: "EUR", periodStart: parseDateOnly("2026-05-10"), tags: [], sourceProvider: "openai", importKey: null },
      // AI tag in the current month.
      { amount: new Decimal("50.00"), currency: "EUR", periodStart: parseDateOnly("2026-06-05"), tags: ["ai"], sourceProvider: null, importKey: null },
      // Not AI: ignored.
      { amount: new Decimal("70.00"), currency: "EUR", periodStart: parseDateOnly("2026-06-06"), tags: ["cloud"], sourceProvider: null, importKey: null },
      // AI CI entry is classified CI first: ignored.
      { amount: new Decimal("30.00"), currency: "EUR", periodStart: parseDateOnly("2026-06-07"), tags: ["ai", "ci"], sourceProvider: null, importKey: "ci-usage:x" },
      // Another currency in the current month.
      { amount: new Decimal("40.00"), currency: "USD", periodStart: parseDateOnly("2026-06-10"), tags: [], sourceProvider: "anthropic", importKey: null },
      // Previous-to-previous month: outside the range.
      { amount: new Decimal("999.00"), currency: "EUR", periodStart: parseDateOnly("2026-04-30"), tags: ["ai"], sourceProvider: null, importKey: null },
      // 31 May is past the same elapsed day (30) of the previous month: excluded.
      { amount: new Decimal("999.00"), currency: "EUR", periodStart: parseDateOnly("2026-05-31"), tags: ["ai"], sourceProvider: null, importKey: null },
    ]);

    const rows = await readAiCostByMonth("ws-1", { asOf: AS_OF, previousMonthKey: "2026-05" });

    expect(costEntry.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      periodStart: { gte: new Date("2026-05-01T00:00:00.000Z"), lte: AS_OF },
    });
    expect(rows?.map((row) => [row.currency, row.currentCost.toFixed(2), row.previousCost.toFixed(2)])).toEqual([
      ["EUR", "50.00", "100.00"],
      ["USD", "40.00", "0.00"],
    ]);
  });

  it("returns null (quiet) when the ledger read hits its bound", async () => {
    costEntry.findMany.mockResolvedValue(
      Array.from({ length: MAX_ALERT_LEDGER_ROWS + 1 }, () => ({
        amount: new Decimal("1.00"),
        currency: "EUR",
        periodStart: parseDateOnly("2026-06-01"),
        tags: ["ai"],
        sourceProvider: null,
        importKey: null,
      })),
    );
    expect(await readAiCostByMonth("ws-1", { asOf: AS_OF, previousMonthKey: "2026-05" })).toBeNull();
  });
});

describe("readAcceptanceByMonth", () => {
  it("counts accepted and known-outcome runs per month in the workspace time zone", async () => {
    agentRun.findMany.mockResolvedValue([
      { outcome: "ACCEPTED", createdAt: new Date("2026-05-02T10:00:00.000Z") },
      { outcome: "FAILED", createdAt: new Date("2026-05-03T10:00:00.000Z") },
      { outcome: "UNKNOWN", createdAt: new Date("2026-05-04T10:00:00.000Z") },
      { outcome: "ACCEPTED", createdAt: new Date("2026-05-05T10:00:00.000Z") },
      { outcome: "ACCEPTED", createdAt: new Date("2026-06-01T10:00:00.000Z") },
      { outcome: "UNKNOWN", createdAt: new Date("2026-06-02T10:00:00.000Z") },
      // 31 May is past the same elapsed day (30) of the previous month: excluded.
      { outcome: "ACCEPTED", createdAt: new Date("2026-05-31T10:00:00.000Z") },
      // July in Paris: ignored.
      { outcome: "ACCEPTED", createdAt: new Date("2026-06-30T23:30:00.000Z") },
    ]);

    const counts = await readAcceptanceByMonth("ws-1", { asOf: AS_OF, timeZone: TZ });

    expect(counts).toEqual({
      current: { accepted: 1, known: 1 },
      previous: { accepted: 2, known: 3 },
    });
    expect(agentRun.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      createdAt: {
        gte: new Date("2026-04-29T00:00:00.000Z"),
        lt: new Date("2026-07-03T00:00:00.000Z"),
      },
    });
    expect(agentRun.findMany.mock.calls[0][0].take).toBe(MAX_METRIC_RUNS + 1);
  });

  it("returns null (quiet) when the run read hits its bound", async () => {
    agentRun.findMany.mockResolvedValue(
      Array.from({ length: MAX_METRIC_RUNS + 1 }, () => ({
        outcome: "ACCEPTED",
        createdAt: new Date("2026-06-01T10:00:00.000Z"),
      })),
    );
    expect(await readAcceptanceByMonth("ws-1", { asOf: AS_OF, timeZone: TZ })).toBeNull();
  });
});

describe("like-for-like month windows", () => {
  it("compares the current month through the as-of day with the same elapsed days last month", async () => {
    agentRun.findMany.mockResolvedValue([
      // Previous month: 10 May counts for a 15 June as-of, 20 May does not.
      { outcome: "ACCEPTED", createdAt: new Date("2026-05-10T10:00:00.000Z") },
      { outcome: "ACCEPTED", createdAt: new Date("2026-05-20T10:00:00.000Z") },
      // Current month: 5 June counts, 20 June is after the as-of day.
      { outcome: "ACCEPTED", createdAt: new Date("2026-06-05T10:00:00.000Z") },
      { outcome: "FAILED", createdAt: new Date("2026-06-20T10:00:00.000Z") },
    ]);

    const counts = await readAcceptanceByMonth("ws-1", {
      asOf: parseDateOnly("2026-06-15"),
      timeZone: TZ,
    });

    expect(counts).toEqual({
      current: { accepted: 1, known: 1 },
      previous: { accepted: 1, known: 1 },
    });
  });

  it("caps the previous month's window at its last day", async () => {
    // 31 March as-of: February 2026 has 28 days, all of them are in the previous window.
    agentRun.findMany.mockResolvedValue([
      { outcome: "ACCEPTED", createdAt: new Date("2026-02-28T10:00:00.000Z") },
      { outcome: "ACCEPTED", createdAt: new Date("2026-03-31T10:00:00.000Z") },
    ]);

    const counts = await readAcceptanceByMonth("ws-1", {
      asOf: parseDateOnly("2026-03-31"),
      timeZone: TZ,
    });

    expect(counts).toEqual({
      current: { accepted: 1, known: 1 },
      previous: { accepted: 1, known: 1 },
    });
  });
});
