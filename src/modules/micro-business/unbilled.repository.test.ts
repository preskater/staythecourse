import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";

const listProjectMappingsMock = vi.fn();
const listProjectsMock = vi.fn();

const unbilledWorkDecision = { findMany: vi.fn(), create: vi.fn() };
const pullRequestSnapshot = { findMany: vi.fn() };
const project = { findFirst: vi.fn() };
const revenueDocument = { findFirst: vi.fn(), findMany: vi.fn() };

vi.mock("./mapping.repository", () => ({
  listProjectMappings: (...args: unknown[]) => listProjectMappingsMock(...args),
}));
vi.mock("./repository", () => ({
  listProjects: (...args: unknown[]) => listProjectsMock(...args),
}));
vi.mock("@/lib/db", () => ({
  getPrisma: () => ({ unbilledWorkDecision, pullRequestSnapshot, project, revenueDocument }),
}));

const {
  createUnbilledDecision,
  MAX_UNBILLED_DECISIONS,
  MAX_UNBILLED_INVOICES,
  MAX_UNBILLED_LINK_INVOICES,
  MAX_UNBILLED_PRS,
  readLinkInvoices,
  readUnbilledInputs,
  UnbilledInputTooLargeError,
} = await import("./unbilled.repository");

const AS_OF = parseDateOnly("2026-06-30");

beforeEach(() => {
  vi.clearAllMocks();
  listProjectMappingsMock.mockResolvedValue([]);
  listProjectsMock.mockResolvedValue([
    {
      id: "P1",
      name: "Refonte",
      billingModel: "FIXED_PRICE",
      archived: false,
    },
  ]);
  revenueDocument.findMany.mockReset().mockResolvedValue([
    {
      id: "inv-1",
      projectId: "P1",
      kind: "INVOICE",
      issuedOn: parseDateOnly("2026-06-05"),
      amount: new Decimal("100.00"),
      currency: "EUR",
    },
  ]);
  unbilledWorkDecision.findMany.mockResolvedValue([
    {
      id: "d-1",
      projectId: "P1",
      periodMonth: "2026-06",
      action: "DISMISS",
      invoiceId: null,
      reason: "Déjà facturé",
      createdBy: "user-1",
      createdAt: new Date("2026-06-21T10:00:00.000Z"),
    },
  ]);
  pullRequestSnapshot.findMany.mockResolvedValue([
    {
      id: "pr-1",
      repository: "Acme/App",
      number: 12,
      title: "Fix",
      url: "https://example.test/Acme/App/pull/12",
      // 23:30 UTC on the 15th is the 16th in Paris.
      mergedAt: new Date("2026-06-15T23:30:00.000Z"),
      headBranch: "main",
      files: [{ path: "src/a.ts" }],
    },
  ]);
});

describe("readUnbilledInputs", () => {
  it("reads the workspace's merged activity, decisions, projects and invoices, bounded", async () => {
    const source = await readUnbilledInputs("ws-1", { asOf: AS_OF, timeZone: "Europe/Paris" });

    expect(pullRequestSnapshot.findMany.mock.calls[0][0].where).toEqual({
      connection: { workspaceId: "ws-1" },
      state: "MERGED",
      mergedAt: { not: null, gte: new Date("2025-06-30T00:00:00.000Z") },
    });
    expect(pullRequestSnapshot.findMany.mock.calls[0][0].take).toBe(MAX_UNBILLED_PRS + 1);
    expect(unbilledWorkDecision.findMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws-1" });
    expect(unbilledWorkDecision.findMany.mock.calls[0][0].take).toBe(MAX_UNBILLED_DECISIONS + 1);
    expect(revenueDocument.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      kind: "INVOICE",
      issuedOn: { gte: new Date("2025-07-01T00:00:00.000Z"), lte: AS_OF },
    });
    expect(revenueDocument.findMany.mock.calls[0][0].take).toBe(MAX_UNBILLED_INVOICES + 1);

    expect(source.truncated).toBe(false);
    expect(source.inputs.projects).toEqual([
      { id: "P1", name: "Refonte", billingModel: "FIXED_PRICE", archived: false },
    ]);
    expect(source.inputs.pullRequests[0]).toMatchObject({
      id: "pr-1",
      repository: "Acme/App",
      number: 12,
      branch: "main",
      paths: ["src/a.ts"],
    });
    expect(source.inputs.pullRequests[0].mergedOn.toISOString().slice(0, 10)).toBe("2026-06-16");
    expect(source.inputs.decisions[0]).toMatchObject({ id: "d-1", action: "DISMISS", periodMonth: "2026-06" });
    expect(source.inputs.invoices[0]).toMatchObject({ id: "inv-1", kind: "INVOICE", currency: "EUR" });
    expect(source.inputs.invoices[0].amount.toFixed(2)).toBe("100.00");
  });

  it("flags a truncated pull request read and refuses a truncated decision history", async () => {
    pullRequestSnapshot.findMany.mockResolvedValue(
      Array.from({ length: MAX_UNBILLED_PRS + 1 }, (_, index) => ({
        id: `pr-${index}`,
        repository: "Acme/App",
        number: index,
        title: "x",
        url: "https://example.test",
        mergedAt: new Date("2026-06-15T10:00:00.000Z"),
        headBranch: "main",
        files: [],
      })),
    );
    const truncated = await readUnbilledInputs("ws-1", { asOf: AS_OF, timeZone: "Europe/Paris" });
    expect(truncated.truncated).toBe(true);
    expect(truncated.inputs.pullRequests).toHaveLength(MAX_UNBILLED_PRS);

    unbilledWorkDecision.findMany.mockResolvedValue(
      Array.from({ length: MAX_UNBILLED_DECISIONS + 1 }, () => ({})),
    );
    await expect(readUnbilledInputs("ws-1", { asOf: AS_OF })).rejects.toBeInstanceOf(
      UnbilledInputTooLargeError,
    );

    unbilledWorkDecision.findMany.mockResolvedValue([]);
    revenueDocument.findMany.mockResolvedValue(
      Array.from({ length: MAX_UNBILLED_INVOICES + 1 }, () => ({})),
    );
    await expect(readUnbilledInputs("ws-1", { asOf: AS_OF })).rejects.toBeInstanceOf(
      UnbilledInputTooLargeError,
    );
  });
});

describe("readLinkInvoices", () => {
  it("reads manual invoices of the given projects or ids, workspace-scoped and bounded", async () => {
    const invoices = await readLinkInvoices("ws-1", { projectIds: ["P1"], invoiceIds: ["inv-9"] });

    expect(revenueDocument.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      kind: "INVOICE",
      OR: [{ projectId: { in: ["P1"] } }, { id: { in: ["inv-9"] } }],
    });
    expect(revenueDocument.findMany.mock.calls[0][0].take).toBe(MAX_UNBILLED_LINK_INVOICES + 1);
    expect(invoices[0].amount.toFixed(2)).toBe("100.00");
  });

  it("queries nothing matching with no ids, and refuses an over-bound read", async () => {
    await readLinkInvoices("ws-1", {});
    expect(revenueDocument.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      kind: "INVOICE",
      id: { in: [] },
    });

    revenueDocument.findMany.mockResolvedValue(
      Array.from({ length: MAX_UNBILLED_LINK_INVOICES + 1 }, () => ({})),
    );
    await expect(readLinkInvoices("ws-1", { projectIds: ["P1"] })).rejects.toBeInstanceOf(
      UnbilledInputTooLargeError,
    );
  });
});

describe("createUnbilledDecision", () => {
  const base = {
    workspaceId: "ws-1",
    projectId: "P1",
    periodMonth: "2026-06",
    createdBy: "user-1",
  };

  it("refuses a foreign project without writing", async () => {
    project.findFirst.mockResolvedValue(null);
    const result = await createUnbilledDecision({
      ...base,
      action: "DRAFT_BILLING",
      invoiceId: null,
      reason: null,
    });
    expect(result).toEqual({ status: "project_not_found" });
    expect(project.findFirst.mock.calls[0][0].where).toEqual({ id: "P1", workspaceId: "ws-1" });
    expect(unbilledWorkDecision.create).not.toHaveBeenCalled();
  });

  it("refuses a non-billable project without writing", async () => {
    project.findFirst.mockResolvedValue({ id: "P1", billingModel: "INTERNAL" });
    const result = await createUnbilledDecision({
      ...base,
      action: "DRAFT_BILLING",
      invoiceId: null,
      reason: null,
    });
    expect(result).toEqual({ status: "project_not_billable" });
    expect(unbilledWorkDecision.create).not.toHaveBeenCalled();
  });

  it("links only a manual invoice of the same project and workspace", async () => {
    project.findFirst.mockResolvedValue({ id: "P1", billingModel: "FIXED_PRICE" });
    revenueDocument.findFirst.mockResolvedValue(null);

    const refused = await createUnbilledDecision({
      ...base,
      action: "LINK_INVOICE",
      invoiceId: "inv-other",
      reason: null,
    });
    expect(refused).toEqual({ status: "invoice_not_found" });
    expect(revenueDocument.findFirst.mock.calls[0][0].where).toEqual({
      id: "inv-other",
      workspaceId: "ws-1",
      projectId: "P1",
      kind: "INVOICE",
    });
    expect(unbilledWorkDecision.create).not.toHaveBeenCalled();

    revenueDocument.findFirst.mockResolvedValue({ id: "inv-1" });
    unbilledWorkDecision.create.mockResolvedValue({ id: "d-new" });
    const created = await createUnbilledDecision({
      ...base,
      action: "LINK_INVOICE",
      invoiceId: "inv-1",
      reason: null,
    });
    expect(created).toEqual({ status: "created", id: "d-new" });
    expect(unbilledWorkDecision.create.mock.calls[0][0].data).toEqual({
      workspaceId: "ws-1",
      projectId: "P1",
      periodMonth: "2026-06",
      action: "LINK_INVOICE",
      invoiceId: "inv-1",
      reason: null,
      createdBy: "user-1",
    });
  });

  it("stores the reason only for a dismissal and nothing extra for a draft", async () => {
    project.findFirst.mockResolvedValue({ id: "P1", billingModel: "FIXED_PRICE" });
    unbilledWorkDecision.create.mockResolvedValue({ id: "d-new" });

    await createUnbilledDecision({
      ...base,
      action: "DISMISS",
      invoiceId: null,
      reason: "Déjà facturé",
    });
    expect(revenueDocument.findFirst).not.toHaveBeenCalled();
    expect(unbilledWorkDecision.create.mock.calls[0][0].data).toMatchObject({
      action: "DISMISS",
      invoiceId: null,
      reason: "Déjà facturé",
    });

    await createUnbilledDecision({
      ...base,
      action: "DRAFT_BILLING",
      invoiceId: null,
      reason: null,
    });
    expect(unbilledWorkDecision.create.mock.calls[1][0].data).toMatchObject({
      action: "DRAFT_BILLING",
      invoiceId: null,
      reason: null,
    });
  });
});
