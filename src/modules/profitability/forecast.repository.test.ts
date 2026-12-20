import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";

const project = { findMany: vi.fn(), findFirst: vi.fn() };
const revenueDocument = { findMany: vi.fn() };
const costEntry = { findMany: vi.fn() };
const projectEstimate = { findMany: vi.fn(), create: vi.fn() };
const projectForecastOverride = { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() };
const aiSubscription = { findMany: vi.fn() };
const businessExpense = { findMany: vi.fn() };

vi.mock("@/lib/db", () => ({
  getPrisma: () => ({
    project,
    revenueDocument,
    costEntry,
    projectEstimate,
    projectForecastOverride,
    aiSubscription,
    businessExpense,
  }),
}));

const {
  createProjectEstimate,
  createProjectForecastOverride,
  ForecastInputTooLargeError,
  MAX_FORECAST_RECORDS,
  readForecastInputs,
  revokeProjectForecastOverride,
} = await import("./forecast.repository");

const AS_OF = parseDateOnly("2026-06-30");

beforeEach(() => {
  vi.clearAllMocks();
  project.findMany.mockResolvedValue([
    { id: "P1", name: "Refonte", currency: "EUR", endDate: parseDateOnly("2026-09-30") },
  ]);
  revenueDocument.findMany.mockResolvedValue([]);
  costEntry.findMany.mockResolvedValue([]);
  projectEstimate.findMany.mockResolvedValue([
    {
      id: "est-1",
      projectId: "P1",
      currency: "EUR",
      amount: new Decimal("200.00"),
      rationale: "Solde du devis",
      recordedOn: parseDateOnly("2026-06-15"),
      createdBy: "user-1",
      createdAt: new Date("2026-06-15T10:00:00.000Z"),
    },
  ]);
  projectForecastOverride.findMany.mockResolvedValue([
    {
      id: "ovr-1",
      projectId: "P1",
      currency: "EUR",
      amount: new Decimal("450.00"),
      rationale: "Forfait négocié",
      recordedOn: parseDateOnly("2026-06-20"),
      createdBy: "user-1",
      createdAt: new Date("2026-06-20T10:00:00.000Z"),
      revokedAt: null,
      revokedBy: null,
    },
  ]);
  aiSubscription.findMany.mockResolvedValue([
    {
      id: "sub-1",
      provider: "OpenAI",
      plan: "Team",
      seats: 2,
      seatPrice: new Decimal("50.00"),
      currency: "EUR",
      frequency: "MONTHLY",
      startDate: parseDateOnly("2026-01-15"),
      cancelledOn: null,
      allowance: null,
      ownerId: null,
      allocationPolicyId: null,
      createdBy: "user-1",
      notes: null,
      _count: { renewals: 3 },
    },
  ]);
  businessExpense.findMany.mockResolvedValue([
    {
      id: "exp-1",
      label: "Hébergement",
      vendor: null,
      kind: "EXPENSE",
      amount: new Decimal("30.00"),
      currency: "EUR",
      frequency: "MONTHLY",
      startDate: parseDateOnly("2026-01-10"),
      endDate: null,
      notes: null,
    },
  ]);
});

describe("readForecastInputs", () => {
  it("reads every input workspace-scoped and up to the as-of day", async () => {
    const inputs = await readForecastInputs("ws-1", AS_OF);

    for (const mock of [
      projectEstimate.findMany,
      projectForecastOverride.findMany,
      aiSubscription.findMany,
      businessExpense.findMany,
      revenueDocument.findMany,
      costEntry.findMany,
    ]) {
      expect(mock.mock.calls[0][0].where).toMatchObject({ workspaceId: "ws-1" });
    }
    expect(project.findMany.mock.calls.every(([args]) => args.where.workspaceId === "ws-1")).toBe(true);

    // Manual records only up to the as-of day, revoked overrides excluded, bounded.
    expect(projectEstimate.findMany.mock.calls[0][0].where.recordedOn).toEqual({ lte: AS_OF });
    expect(projectEstimate.findMany.mock.calls[0][0].take).toBe(MAX_FORECAST_RECORDS + 1);
    expect(projectForecastOverride.findMany.mock.calls[0][0].where).toMatchObject({
      workspaceId: "ws-1",
      revokedAt: null,
      recordedOn: { lte: AS_OF },
    });
    // The ledger read has no lower bound: the whole history up to the as-of day.
    expect(revenueDocument.findMany.mock.calls[0][0].where.OR[0].issuedOn).toEqual({ lte: AS_OF });
    expect(costEntry.findMany.mock.calls[0][0].where.periodStart).toEqual({ lte: AS_OF });

    expect(inputs.projects).toEqual([
      { id: "P1", name: "Refonte", currency: "EUR", endDate: parseDateOnly("2026-09-30") },
    ]);
    expect(inputs.estimates[0].amount.toFixed(2)).toBe("200.00");
    expect(inputs.overrides[0].amount.toFixed(2)).toBe("450.00");
    expect(inputs.subscriptions[0]).toMatchObject({ id: "sub-1", seats: 2, provider: "OpenAI" });
    expect(inputs.businessExpenses[0]).toMatchObject({ id: "exp-1", currency: "EUR" });
  });

  it("refuses a truncated manual-record read rather than computing on part of them", async () => {
    projectEstimate.findMany.mockResolvedValue(Array.from({ length: MAX_FORECAST_RECORDS + 1 }, () => ({})));
    await expect(readForecastInputs("ws-1", AS_OF)).rejects.toBeInstanceOf(ForecastInputTooLargeError);
  });
});

describe("manual record writes", () => {
  const write = {
    workspaceId: "ws-1",
    projectId: "P1",
    currency: "EUR",
    amount: new Decimal("200.00"),
    rationale: "Solde du devis",
    recordedOn: AS_OF,
    createdBy: "user-1",
  };

  it("records an estimate only for a project of the workspace", async () => {
    project.findFirst.mockResolvedValue({ id: "P1" });
    projectEstimate.create.mockResolvedValue({ id: "est-new" });

    expect(await createProjectEstimate(write)).toEqual({ id: "est-new" });
    expect(project.findFirst.mock.calls[0][0].where).toEqual({ id: "P1", workspaceId: "ws-1" });
    expect(projectEstimate.create.mock.calls[0][0].data).toMatchObject({
      workspaceId: "ws-1",
      projectId: "P1",
      currency: "EUR",
      rationale: "Solde du devis",
      createdBy: "user-1",
    });
  });

  it("refuses a foreign project without writing", async () => {
    project.findFirst.mockResolvedValue(null);
    expect(await createProjectEstimate(write)).toBeNull();
    expect(projectEstimate.create).not.toHaveBeenCalled();
  });

  it("records an override only for a project of the workspace", async () => {
    project.findFirst.mockResolvedValue({ id: "P1" });
    projectForecastOverride.create.mockResolvedValue({ id: "ovr-new" });

    expect(await createProjectForecastOverride(write)).toEqual({ id: "ovr-new" });
    expect(project.findFirst.mock.calls[0][0].where).toEqual({ id: "P1", workspaceId: "ws-1" });
    expect(projectForecastOverride.create.mock.calls[0][0].data).toMatchObject({
      workspaceId: "ws-1",
      projectId: "P1",
      createdBy: "user-1",
    });
  });

  it("revokes an active override of the workspace only", async () => {
    projectForecastOverride.updateMany.mockResolvedValue({ count: 1 });
    const revokedAt = new Date("2026-06-30T09:00:00.000Z");

    expect(
      await revokeProjectForecastOverride({ workspaceId: "ws-1", id: "ovr-1", revokedBy: "user-1", revokedAt }),
    ).toBe(true);
    expect(projectForecastOverride.updateMany.mock.calls[0][0].where).toEqual({
      id: "ovr-1",
      workspaceId: "ws-1",
      revokedAt: null,
    });
    expect(projectForecastOverride.updateMany.mock.calls[0][0].data).toEqual({
      revokedAt,
      revokedBy: "user-1",
    });

    projectForecastOverride.updateMany.mockResolvedValue({ count: 0 });
    expect(
      await revokeProjectForecastOverride({ workspaceId: "ws-1", id: "ovr-foreign", revokedBy: "user-1", revokedAt }),
    ).toBe(false);
  });
});
