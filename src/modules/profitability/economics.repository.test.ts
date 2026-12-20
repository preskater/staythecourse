import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import {
  MAX_PROJECT_REVENUE_DOCUMENTS,
  ProjectRevenueTooLargeError,
} from "@/modules/micro-business/repository";

const revenueDocument = { findMany: vi.fn() };
const billingInvoice = { findMany: vi.fn() };
const projectEstimate = { findMany: vi.fn() };
const timeEntry = { aggregate: vi.fn(), findMany: vi.fn() };
const issueSnapshot = { findMany: vi.fn() };
const pullRequestSnapshot = { findMany: vi.fn() };

vi.mock("@/lib/db", () => ({
  getPrisma: () => ({
    revenueDocument,
    billingInvoice,
    projectEstimate,
    timeEntry,
    issueSnapshot,
    pullRequestSnapshot,
  }),
}));

const {
  EconomicsInputTooLargeError,
  listProjectRevenueDocuments,
  MAX_ECONOMICS_ESTIMATES,
  readProjectEstimates,
  readProjectImportedInvoices,
  readProjectTimeEntries,
  readRepositoryNames,
  TIME_ENTRY_PAGE,
} = await import("./economics.repository");

const AS_OF = parseDateOnly("2026-06-30");

function revenueRow(id: string, projectId: string) {
  return {
    id,
    kind: "INVOICE",
    projectId,
    clientId: null,
    currency: "EUR",
    amount: new Decimal("100.00"),
    issuedOn: parseDateOnly("2026-05-01"),
    dueOn: null,
    recognizedOn: null,
    recognizedAmount: null,
    notes: null,
    project: { name: projectId === "P1" ? "Refonte" : "Audit" },
    client: null,
    creditNoteFor: null,
    creditedBy: [],
    payments: [],
    refunds: [],
    writeOffs: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  revenueDocument.findMany = vi.fn().mockResolvedValue([revenueRow("D1", "P1")]);
  billingInvoice.findMany = vi.fn().mockResolvedValue([
    {
      id: "bi-1",
      provider: "STRIPE",
      externalId: "in_1",
      kind: "INVOICE",
      number: "F-001",
      status: "PAID",
      currency: "EUR",
      total: new Decimal("120.00"),
      amountPaid: new Decimal("120.00"),
      amountDue: new Decimal("0.00"),
      issuedAt: new Date("2026-06-15T23:30:00.000Z"),
    },
  ]);
  projectEstimate.findMany = vi.fn().mockResolvedValue([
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
  timeEntry.aggregate = vi.fn().mockResolvedValue({ _sum: { durationMinutes: 150 }, _count: { _all: 3 } });
  timeEntry.findMany = vi.fn().mockResolvedValue([
    {
      id: "te-1",
      spentOn: parseDateOnly("2026-06-20"),
      repository: "Acme/App",
      mergeRequestNumber: 12,
      durationMinutes: 90,
      provider: "GITHUB",
    },
  ]);
  issueSnapshot.findMany = vi.fn().mockResolvedValue([{ repository: "Acme/App" }]);
  pullRequestSnapshot.findMany = vi.fn().mockResolvedValue([]);
});

describe("listProjectRevenueDocuments", () => {
  it("reads only the project's documents, workspace-scoped and bounded", async () => {
    const documents = await listProjectRevenueDocuments("ws-1", "P1");

    expect(revenueDocument.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      projectId: "P1",
    });
    expect(revenueDocument.findMany.mock.calls[0][0].take).toBe(MAX_PROJECT_REVENUE_DOCUMENTS + 1);
    expect(documents.map((document) => document.id)).toEqual(["D1"]);
  });

  it("refuses a truncated project history rather than computing on part of it", async () => {
    revenueDocument.findMany.mockResolvedValue(
      Array.from({ length: MAX_PROJECT_REVENUE_DOCUMENTS + 1 }, () => ({})),
    );
    await expect(listProjectRevenueDocuments("ws-1", "P1")).rejects.toBeInstanceOf(
      ProjectRevenueTooLargeError,
    );
  });
});

describe("readProjectImportedInvoices", () => {
  it("maps matched imported invoices workspace-scoped and converts the issue instant to a day", async () => {
    const result = await readProjectImportedInvoices("ws-1", "P1", "Europe/Paris");

    expect(billingInvoice.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      projectId: "P1",
    });
    expect(result.truncated).toBe(false);
    expect(result.invoices[0]).toMatchObject({
      id: "bi-1",
      provider: "STRIPE",
      status: "PAID",
      currency: "EUR",
    });
    expect(result.invoices[0].total.toFixed(2)).toBe("120.00");
    // 23:30 UTC on the 15th is the 16th in Paris.
    expect(result.invoices[0].issuedOn?.toISOString().slice(0, 10)).toBe("2026-06-16");
  });
});

describe("readProjectEstimates", () => {
  it("reads the project's estimates up to the as-of day, workspace-scoped", async () => {
    const estimates = await readProjectEstimates("ws-1", "P1", AS_OF);

    expect(projectEstimate.findMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      projectId: "P1",
      recordedOn: { lte: AS_OF },
    });
    expect(projectEstimate.findMany.mock.calls[0][0].take).toBe(MAX_ECONOMICS_ESTIMATES + 1);
    expect(estimates[0].amount.toFixed(2)).toBe("200.00");
  });

  it("refuses a truncated estimate history rather than computing on part of it", async () => {
    projectEstimate.findMany.mockResolvedValue(
      Array.from({ length: MAX_ECONOMICS_ESTIMATES + 1 }, () => ({})),
    );
    await expect(readProjectEstimates("ws-1", "P1", AS_OF)).rejects.toBeInstanceOf(
      EconomicsInputTooLargeError,
    );
  });
});

describe("readProjectTimeEntries", () => {
  it("returns the exact total and a bounded page of rows, workspace-scoped", async () => {
    const result = await readProjectTimeEntries("ws-1", "P1", AS_OF);

    const where = { workspaceId: "ws-1", projectId: "P1", spentOn: { lte: AS_OF } };
    expect(timeEntry.aggregate.mock.calls[0][0].where).toEqual(where);
    expect(timeEntry.findMany.mock.calls[0][0].where).toEqual(where);
    expect(timeEntry.findMany.mock.calls[0][0].take).toBe(TIME_ENTRY_PAGE + 1);
    expect(result.totalMinutes).toBe(150);
    expect(result.count).toBe(3);
    expect(result.truncated).toBe(false);
    expect(result.rows[0]).toMatchObject({ id: "te-1", mergeRequestNumber: 12, durationMinutes: 90 });
  });

  it("flags a truncated page while keeping the aggregate total", async () => {
    timeEntry.findMany.mockResolvedValue(
      Array.from({ length: TIME_ENTRY_PAGE + 1 }, (_, index) => ({
        id: `te-${index}`,
        spentOn: AS_OF,
        repository: "Acme/App",
        mergeRequestNumber: null,
        durationMinutes: 10,
        provider: "GITHUB",
      })),
    );
    const result = await readProjectTimeEntries("ws-1", "P1", AS_OF);
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(TIME_ENTRY_PAGE);
    expect(result.totalMinutes).toBe(150);
  });
});

describe("readRepositoryNames", () => {
  it("maps normalised project repositories to their provider-cased snapshot names", async () => {
    const names = await readRepositoryNames("ws-1", ["acme/app"]);
    const where = {
      connection: { workspaceId: "ws-1" },
      repository: { in: ["acme/app"], mode: "insensitive" },
    };
    expect(issueSnapshot.findMany.mock.calls[0][0].where).toEqual(where);
    expect(pullRequestSnapshot.findMany.mock.calls[0][0].where).toEqual(where);
    expect(names.get("acme/app")).toBe("Acme/App");
  });

  it("reads nothing without repositories to look up", async () => {
    expect((await readRepositoryNames("ws-1", [])).size).toBe(0);
    expect(issueSnapshot.findMany).not.toHaveBeenCalled();
  });
});
