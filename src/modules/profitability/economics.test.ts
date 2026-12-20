import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { RevenueDocumentRecord } from "@/modules/micro-business/revenue";
import {
  calculateEstimateVariance,
  calculateProjectCosts,
  calculateProjectRevenue,
} from "./economics";
import type { ProjectForecast } from "./forecast";
import type { CostEntryInput, RevenueDocumentInput } from "./rules";

const d = parseDateOnly;
const AS_OF = d("2026-06-30");

function document(extra: Partial<RevenueDocumentRecord>): RevenueDocumentRecord {
  return {
    id: "doc-default",
    kind: "INVOICE",
    projectId: "P1",
    projectName: "Refonte",
    clientId: null,
    clientName: null,
    currency: "EUR",
    amount: new Decimal("100.00"),
    issuedOn: d("2026-05-01"),
    dueOn: null,
    recognizedOn: null,
    recognizedAmount: null,
    notes: null,
    creditNoteFor: null,
    creditedBy: [],
    payments: [],
    refunds: [],
    writeOffs: [],
    ...extra,
  };
}

function cost(
  id: string,
  amount: string,
  periodStart: string,
  projectId: string | null,
  allocations: [string | null, string][] = [],
  extra: Partial<CostEntryInput> = {},
): CostEntryInput {
  return {
    id,
    amount: new Decimal(amount),
    currency: "EUR",
    periodStart: d(periodStart),
    projectId,
    allocations: allocations.map(([target, value]) => ({
      projectId: target,
      amount: new Decimal(value),
    })),
    notes: null,
    sourceKind: "MANUAL",
    sourceProvider: null,
    actuality: "OBSERVED",
    ...extra,
  };
}

describe("calculateProjectRevenue", () => {
  const creditNote = document({
    id: "CN1",
    kind: "CREDIT_NOTE",
    amount: new Decimal("100.00"),
    issuedOn: d("2026-06-01"),
    creditNoteFor: { id: "INV1", issuedOn: d("2026-05-10") },
  });
  const documents: RevenueDocumentRecord[] = [
    document({
      id: "INV1",
      amount: new Decimal("1000.00"),
      issuedOn: d("2026-05-10"),
      dueOn: d("2026-06-10"),
      creditedBy: [{ id: "CN1", amount: new Decimal("100.00"), issuedOn: d("2026-06-01") }],
      payments: [
        { id: "PAY1", amount: new Decimal("400.00"), paidOn: d("2026-06-05") },
        // After the as-of day: never counted.
        { id: "PAY2", amount: new Decimal("300.00"), paidOn: d("2026-07-05") },
      ],
    }),
    creditNote,
    // Recognition snapshot after the as-of day: issued, not yet recognised.
    document({
      id: "INV2",
      amount: new Decimal("200.00"),
      issuedOn: d("2026-04-01"),
      recognizedOn: d("2026-07-02"),
      recognizedAmount: new Decimal("150.00"),
      writeOffs: [{ id: "WO1", amount: new Decimal("20.00"), writtenOffOn: d("2026-06-20") }],
    }),
    // Snapshot inside the period: counts on its recognition day for its amount.
    document({
      id: "INV3",
      amount: new Decimal("300.00"),
      issuedOn: d("2026-04-05"),
      recognizedOn: d("2026-05-20"),
      recognizedAmount: new Decimal("250.00"),
      payments: [{ id: "PAY3", amount: new Decimal("100.00"), paidOn: d("2026-06-10") }],
      refunds: [{ id: "REF3", amount: new Decimal("50.00"), refundedOn: d("2026-06-15") }],
    }),
    // Issued after the as-of day: absent from every figure.
    document({ id: "INV4", amount: new Decimal("999.00"), issuedOn: d("2026-07-02") }),
    // Another project: never mixed in.
    document({ id: "OTHER", projectId: "P2", amount: new Decimal("5000.00"), issuedOn: d("2026-05-01") }),
  ];

  const result = calculateProjectRevenue("P1", documents, AS_OF);

  it("sums issued, credit notes, collected, written off and outstanding up to the as-of day", () => {
    // Invoiced 1000 + 200 + 300 = 1500; credit note 100; net issued 1400.
    // Collected 400 + (100 - 50) = 450; written off 20; outstanding 900 + 180 + 250 = 930.
    expect(result.summaries).toEqual([expect.objectContaining({ currency: "EUR" })]);
    const eur = result.summaries[0];
    expect(eur.invoiced.toFixed(2)).toBe("1500.00");
    expect(eur.creditNotes.toFixed(2)).toBe("100.00");
    expect(eur.netIssued.toFixed(2)).toBe("1400.00");
    expect(eur.collected.toFixed(2)).toBe("450.00");
    expect(eur.writtenOff.toFixed(2)).toBe("20.00");
    expect(eur.outstanding.toFixed(2)).toBe("930.00");
  });

  it("recognises revenue with the profitability v1 rule: snapshots and credit notes respected", () => {
    // INV1 1000 on issue day, CN1 -100, INV2 not yet recognised, INV3 250 on its snapshot day.
    expect(result.summaries[0].recognised.toFixed(2)).toBe("1150.00");
  });

  it("lists each document as a drill-down source with its derived statement", () => {
    expect(result.documents.map((row) => row.id)).toEqual(["CN1", "INV1", "INV3", "INV2"]);

    const inv1 = result.documents.find((row) => row.id === "INV1")!;
    expect(inv1.status).toBe("OVERDUE");
    expect(inv1.collected?.toFixed(2)).toBe("400.00");
    expect(inv1.outstanding?.toFixed(2)).toBe("500.00");
    expect(inv1.netIssued?.toFixed(2)).toBe("900.00");

    const inv3 = result.documents.find((row) => row.id === "INV3")!;
    expect(inv3.status).toBe("PARTIALLY_PAID");
    expect(inv3.collected?.toFixed(2)).toBe("50.00");
    expect(inv3.outstanding?.toFixed(2)).toBe("250.00");

    const cn1 = result.documents.find((row) => row.id === "CN1")!;
    expect(cn1.creditNoteFor).toEqual({ id: "INV1", issuedOn: d("2026-05-10") });
    expect(cn1.collected).toBeNull();
    expect(cn1.status).toBeNull();
  });

  it("keeps currencies apart", () => {
    const mixed = calculateProjectRevenue(
      "P1",
      [
        document({ id: "EUR1", amount: new Decimal("100.00"), issuedOn: d("2026-05-01") }),
        document({
          id: "USD1",
          currency: "USD",
          amount: new Decimal("50.00"),
          issuedOn: d("2026-05-02"),
        }),
      ],
      AS_OF,
    );
    expect(mixed.summaries.map((row) => [row.currency, row.invoiced.toFixed(2), row.recognised.toFixed(2)])).toEqual([
      ["EUR", "100.00", "100.00"],
      ["USD", "50.00", "50.00"],
    ]);
  });

  it("returns nothing for a project without documents", () => {
    expect(calculateProjectRevenue("MISSING", documents, AS_OF)).toEqual({
      summaries: [],
      documents: [],
    });
  });
});

describe("calculateProjectCosts", () => {
  const revenue: RevenueDocumentInput[] = [
    {
      projectId: "P1",
      currency: "EUR",
      kind: "INVOICE",
      amount: new Decimal("600.00"),
      issuedOn: d("2026-05-01"),
      recognizedOn: null,
      recognizedAmount: null,
    },
    {
      projectId: "P2",
      currency: "EUR",
      kind: "INVOICE",
      amount: new Decimal("400.00"),
      issuedOn: d("2026-05-01"),
      recognizedOn: null,
      recognizedAmount: null,
    },
  ];
  const costEntries: CostEntryInput[] = [
    cost("E1", "500.00", "2026-05-10", "P1", [], { notes: " Serveur " }),
    // 100 to P1, 100 to P2, 100 unallocated remainder (overhead).
    cost("E2", "300.00", "2026-05-12", null, [["P1", "100.00"], ["P2", "100.00"]], {
      sourceKind: "IMPORT",
      actuality: "DERIVED",
    }),
    // P1 gets 20, P2 keeps the 100 remainder.
    cost("E3", "120.00", "2026-05-15", "P2", [["P1", "20.00"]]),
    cost("E4", "60.00", "2026-05-20", null, [], { sourceKind: "PROVIDER", sourceProvider: "openai", actuality: "ESTIMATED" }),
    // After the as-of day: never read.
    cost("E5", "999.00", "2026-07-01", "P1"),
  ];

  const result = calculateProjectCosts(
    {
      projectId: "P1",
      projects: [
        { id: "P1", name: "Refonte" },
        { id: "P2", name: "Audit" },
      ],
      revenueDocuments: revenue,
      costEntries,
    },
    AS_OF,
  );

  it("attributes direct cost, spreads overhead by revenue and derives margin and result", () => {
    // Direct P1: 500 + 100 + 20 = 620. Overhead pool 160 (100 + 60), spread 600:400 -> 96 / 64.
    // Margin 600 - 620 = -20; result -20 - 96 = -116.
    expect(result.ruleVersion).toBe("v1");
    expect(result.costs).toEqual([expect.objectContaining({ currency: "EUR" })]);
    const eur = result.costs[0];
    expect(eur.directCost.toFixed(2)).toBe("620.00");
    expect(eur.overhead.toFixed(2)).toBe("96.00");
    expect(eur.contributionMargin.toFixed(2)).toBe("-20.00");
    expect(eur.result.toFixed(2)).toBe("-116.00");
    expect(eur.overheadPool.toFixed(2)).toBe("160.00");
    // Positive revenue exists in the currency, so the whole pool is spread.
    expect(eur.overheadUnallocated.toFixed(2)).toBe("0.00");
    expect(eur.revenueShareBasis?.projectRevenue.toFixed(2)).toBe("600.00");
    expect(eur.revenueShareBasis?.eligibleRevenue.toFixed(2)).toBe("1000.00");
  });

  it("lists the attributed direct entries and the overhead pool as drill-down sources", () => {
    expect(result.costs[0].directEntries.map((entry) => [entry.entryId, entry.share.toFixed(2), entry.wholeEntry])).toEqual([
      ["E3", "20.00", false],
      ["E2", "100.00", false],
      ["E1", "500.00", true],
    ]);
    const e1 = result.costs[0].directEntries.find((entry) => entry.entryId === "E1")!;
    expect(e1.label).toBe("Serveur");
    expect(e1.source).toBe("Saisie manuelle");
    expect(e1.actuality).toBe("Constaté");
    const e1Row = result.costs[0].directEntries.find((entry) => entry.entryId === "E1")!;
    expect(e1Row.entryAmount.toFixed(2)).toBe("500.00");

    expect(
      result.costs[0].overheadEntries.map((entry) => [entry.entryId, entry.overheadShare.toFixed(2), entry.source]),
    ).toEqual([
      ["E4", "60.00", "Fournisseur : openai"],
      ["E2", "100.00", "Import de fichier"],
    ]);
  });

  it("keeps allocated overhead and unallocated overhead conservative", () => {
    const eur = result.costs[0];
    // The other project receives the complementary share of the pool.
    const p2 = calculateProjectCosts(
      {
        projectId: "P2",
        projects: [
          { id: "P1", name: "Refonte" },
          { id: "P2", name: "Audit" },
        ],
        revenueDocuments: revenue,
        costEntries,
      },
      AS_OF,
    ).costs[0];
    expect(p2.overhead.toFixed(2)).toBe("64.00");
    expect(p2.overhead.plus(eur.overhead).plus(eur.overheadUnallocated).toFixed(2)).toBe("160.00");
  });

  it("returns no row for a project with no cost or revenue in the period", () => {
    expect(
      calculateProjectCosts(
        { projectId: "P3", projects: [{ id: "P1", name: "Refonte" }], revenueDocuments: [], costEntries: [] },
        AS_OF,
      ).costs,
    ).toEqual([]);
  });
});

describe("calculateEstimateVariance", () => {
  const estimates = [
    {
      id: "e1",
      projectId: "P1",
      currency: "EUR",
      amount: new Decimal("400.00"),
      rationale: "Premier estimé",
      recordedOn: d("2026-05-15"),
      createdBy: "owner-1",
      createdAt: d("2026-05-15"),
    },
    {
      id: "e2",
      projectId: "P1",
      currency: "EUR",
      amount: new Decimal("250.00"),
      rationale: "Révisé",
      recordedOn: d("2026-06-20"),
      createdBy: "owner-1",
      createdAt: d("2026-06-20"),
    },
    // After the as-of day: ignored.
    {
      id: "e3",
      projectId: "P1",
      currency: "EUR",
      amount: new Decimal("999.00"),
      rationale: "Futur",
      recordedOn: d("2026-07-05"),
      createdBy: "owner-1",
      createdAt: d("2026-07-05"),
    },
    {
      id: "e-usd",
      projectId: "P1",
      currency: "USD",
      amount: new Decimal("80.00"),
      rationale: "Devise sans prévision",
      recordedOn: d("2026-06-01"),
      createdBy: "owner-1",
      createdAt: d("2026-06-01"),
    },
    // Another project: never mixed in.
    {
      id: "e-other",
      projectId: "P2",
      currency: "EUR",
      amount: new Decimal("10.00"),
      rationale: "Autre projet",
      recordedOn: d("2026-06-01"),
      createdBy: "owner-1",
      createdAt: d("2026-06-01"),
    },
  ];
  const costEntries = [
    cost("E1", "500.00", "2026-05-10", "P1"),
    // P1 gets 200 on 05-20; the other 100 is overhead.
    cost("E2", "300.00", "2026-05-20", null, [["P1", "200.00"]]),
    cost("E3", "100.00", "2026-06-25", "P1"),
  ];
  const forecastRow = (total: string | null): ProjectForecast => ({
    projectId: "P1",
    projectName: "Refonte",
    currency: "EUR",
    asOf: AS_OF,
    endDate: d("2026-09-30"),
    actualToDate: new Decimal("800.00"),
    remaining: { state: "complete", amount: new Decimal("0.00") },
    recurring: {
      subscriptions: new Decimal("0.00"),
      businessExpenses: new Decimal("0.00"),
      total: new Decimal("0.00"),
    },
    computedTotal: total === null ? null : new Decimal(total),
    override: null,
    total: total === null ? null : new Decimal(total),
    overridden: false,
  });

  it("computes the implied completion total and the variance against the retained total", () => {
    const result = calculateEstimateVariance(
      {
        projectId: "P1",
        estimates,
        costEntries,
        forecast: [forecastRow("1000.00")],
      },
      AS_OF,
    );

    expect(result.map((row) => row.currency)).toEqual(["EUR", "USD"]);
    const eur = result[0];
    expect(eur.retainedTotal?.toFixed(2)).toBe("1000.00");
    expect(eur.rows.map((row) => row.id)).toEqual(["e2", "e1"]);

    // e2 (06-20): direct cost 500 + 200 = 700; implied 950; variance 1000 - 950 = +50.
    const e2 = eur.rows[0];
    expect(e2.latest).toBe(true);
    expect(e2.directCostAtEstimate.toFixed(2)).toBe("700.00");
    expect(e2.estimatedRemaining.toFixed(2)).toBe("250.00");
    expect(e2.impliedTotal.toFixed(2)).toBe("950.00");
    expect(e2.variance?.toFixed(2)).toBe("50.00");

    // e1 (05-15): direct cost 500; implied 900; variance +100.
    const e1 = eur.rows[1];
    expect(e1.latest).toBe(false);
    expect(e1.impliedTotal.toFixed(2)).toBe("900.00");
    expect(e1.variance?.toFixed(2)).toBe("100.00");
  });

  it("gives a negative variance when the forecast stays under the estimate", () => {
    const result = calculateEstimateVariance(
      {
        projectId: "P1",
        estimates,
        costEntries,
        forecast: [forecastRow("900.00")],
      },
      AS_OF,
    );
    // Latest e2: 900 - 950 = -50 (économie).
    expect(result[0].rows[0].variance?.toFixed(2)).toBe("-50.00");
  });

  it("reads an unknown retained total as unknown variance, never zero", () => {
    const result = calculateEstimateVariance(
      {
        projectId: "P1",
        estimates,
        costEntries,
        forecast: [forecastRow(null)],
      },
      AS_OF,
    );

    expect(result[0].retainedTotal).toBeNull();
    expect(result[0].rows[0].variance).toBeNull();
    // USD has no forecast row at all: retained and variance stay unknown.
    expect(result[1].currency).toBe("USD");
    expect(result[1].retainedTotal).toBeNull();
    expect(result[1].rows[0].variance).toBeNull();
    expect(result[1].rows[0].latest).toBe(true);
  });

  it("returns nothing when no estimate exists for the project", () => {
    expect(
      calculateEstimateVariance(
        { projectId: "P9", estimates, costEntries, forecast: [] },
        AS_OF,
      ),
    ).toEqual([]);
  });
});
