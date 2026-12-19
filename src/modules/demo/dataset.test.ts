import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import { inboxEntryState } from "@/modules/ai-costs/inbox";
import { calculateProfitability } from "@/modules/profitability/rules";
import {
  DEMO_IDS,
  DEMO_SCENARIOS,
  buildDemoDataset,
  type DemoDataset,
} from "./dataset";
import { DEMO_MODULE_KEYS, DEMO_WORKSPACE_ID, DEMO_WORKSPACE_NAME } from "./domain";

const ANCHOR = parseDateOnly("2026-12-19");
const DAY_MS = 86_400_000;
const daysFromAnchor = (days: number) => new Date(ANCHOR.getTime() + days * DAY_MS);

function entryState(dataset: DemoDataset, entryId: string) {
  const entry = dataset.costEntries.find((row) => row.id === entryId)!;
  const total = new Decimal(entry.amount);
  const allocated = dataset.allocations
    .filter((allocation) => allocation.entryId === entryId)
    .reduce((sum, allocation) => sum.plus(allocation.amount), new Decimal(0));
  const unallocated = total.minus(allocated);
  return {
    state: inboxEntryState({
      allocated: { amount: allocated },
      unallocated: { amount: unallocated },
    }),
    allocated: allocated.toFixed(2),
    unallocated: unallocated.toFixed(2),
  };
}

describe("buildDemoDataset determinism", () => {
  it("produces the same dataset twice for the same anchor day", () => {
    expect(buildDemoDataset(ANCHOR)).toEqual(buildDemoDataset(ANCHOR));
  });

  it("keeps the same ids, labels and amounts when the anchor day changes", () => {
    const first = buildDemoDataset(ANCHOR);
    const other = buildDemoDataset(parseDateOnly("2027-02-03"));

    expect(other.projects.map((row) => [row.id, row.name])).toEqual(
      first.projects.map((row) => [row.id, row.name]),
    );
    expect(other.documents.map((row) => [row.id, row.amount])).toEqual(
      first.documents.map((row) => [row.id, row.amount]),
    );
    expect(other.costEntries.map((row) => [row.id, row.amount])).toEqual(
      first.costEntries.map((row) => [row.id, row.amount]),
    );
    expect(other.documents[0].issuedOn).not.toEqual(first.documents[0].issuedOn);
  });

  it("derives the current-month periods from the anchor, whatever the day of the month", () => {
    const firstOfMonth = buildDemoDataset(parseDateOnly("2026-12-01"));
    const lastOfMonth = buildDemoDataset(parseDateOnly("2026-12-31"));

    for (const dataset of [firstOfMonth, lastOfMonth]) {
      const entry = dataset.costEntries.find((row) => row.id === DEMO_IDS.costs.profitableAi)!;
      expect(entry.periodStart).toEqual(parseDateOnly("2026-12-01"));
      expect(entry.periodEnd).toEqual(parseDateOnly("2026-12-31"));

      const incomplete = dataset.costEntries.find(
        (row) => row.id === DEMO_IDS.costs.incompleteEstimate,
      )!;
      expect(incomplete.periodEnd).toEqual(parseDateOnly("2027-01-05"));
    }
  });
});

describe("demo workspace isolation and labelling", () => {
  const dataset = buildDemoDataset(ANCHOR);

  it("marks every workspace-scoped row for the reserved demo workspace only", () => {
    expect(dataset.workspace.id).toBe(DEMO_WORKSPACE_ID);
    expect(dataset.workspace.name).toBe(DEMO_WORKSPACE_NAME);
    expect(dataset.modules.map((row) => row.moduleKey)).toEqual([...DEMO_MODULE_KEYS]);

    const scoped = [
      ...dataset.modules,
      ...dataset.onboardingSteps,
      ...dataset.clients,
      ...dataset.projects,
      ...dataset.documents,
      ...dataset.payments,
      ...dataset.costEntries,
    ];
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((row) => row.workspaceId === DEMO_WORKSPACE_ID)).toBe(true);
    expect(dataset.onboarding.workspaceId).toBe(DEMO_WORKSPACE_ID);

    const entryIds = new Set(dataset.costEntries.map((row) => row.id));
    expect(dataset.allocations.every((row) => entryIds.has(row.entryId))).toBe(true);
  });

  it("marks all onboarding steps skipped so the wizard prompt stays out of the demo", () => {
    expect(dataset.onboardingSteps).toHaveLength(5);
    expect(
      dataset.onboardingSteps.every(
        (row) => row.status === "SKIPPED" && row.workspaceId === DEMO_WORKSPACE_ID,
      ),
    ).toBe(true);
  });

  it("labels every client, project, document and cost as fictitious demo data", () => {
    expect(dataset.clients.every((row) => /Démo/.test(row.name) && /ficti/i.test(row.notes))).toBe(
      true,
    );
    expect(dataset.clients.every((row) => row.email.endsWith("@example.test"))).toBe(true);
    expect(dataset.projects.every((row) => /Démo/.test(row.name) && /ficti/i.test(row.notes))).toBe(
      true,
    );
    expect(dataset.documents.every((row) => /ficti/i.test(row.notes))).toBe(true);
    expect(dataset.costEntries.every((row) => /ficti/i.test(row.notes))).toBe(true);
    expect(DEMO_SCENARIOS).toEqual(["PROFITABLE", "AT_RISK", "INCOMPLETE", "UNALLOCATED"]);
  });

  it("contains no provider, credential or connection data", () => {
    const serialised = JSON.stringify(dataset);

    expect(serialised).not.toMatch(
      /credentialsCiphertext|passwordHash|ciphertext|ghp_|glpat-|sk-ant|Bearer /i,
    );
    expect(serialised).not.toMatch(/integrationConnection|apiConnection|providerCredential/i);
  });
});

describe("the four profitability scenarios", () => {
  const dataset = buildDemoDataset(ANCHOR);

  function profitability() {
    return calculateProfitability(
      {
        projects: dataset.projects.map((row) => ({ id: row.id, name: row.name })),
        revenueDocuments: dataset.documents.map((row) => ({
          projectId: row.projectId,
          currency: row.currency,
          kind: row.kind,
          amount: new Decimal(row.amount),
          issuedOn: row.issuedOn,
          recognizedOn: null,
          recognizedAmount: null,
        })),
        costEntries: dataset.costEntries.map((row) => ({
          amount: new Decimal(row.amount),
          currency: row.currency,
          periodStart: row.periodStart,
          projectId: row.projectId,
          allocations: dataset.allocations
            .filter((allocation) => allocation.entryId === row.id)
            .map((allocation) => ({
              amount: new Decimal(allocation.amount),
              projectId: allocation.projectId,
            })),
        })),
      },
      { from: daysFromAnchor(-90), to: ANCHOR },
    );
  }

  it("makes the profitable project clearly profitable, the at-risk project negative", () => {
    const result = profitability();
    const byProject = new Map(result.projects.map((row) => [row.projectId, row]));

    const profitable = byProject.get(DEMO_IDS.projects.profitable)!;
    expect(profitable.revenue.toFixed(2)).toBe("4800.00");
    expect(profitable.directCost.toFixed(2)).toBe("1200.00");
    expect(profitable.contributionMargin.toFixed(2)).toBe("3600.00");
    expect(profitable.overhead.toFixed(2)).toBe("751.81");
    expect(profitable.result.toFixed(2)).toBe("2848.19");

    const atRisk = byProject.get(DEMO_IDS.projects.atRisk)!;
    expect(atRisk.revenue.toFixed(2)).toBe("2000.00");
    expect(atRisk.directCost.toFixed(2)).toBe("3400.00");
    expect(atRisk.contributionMargin.toFixed(2)).toBe("-1400.00");
    expect(atRisk.overhead.toFixed(2)).toBe("313.25");
    expect(atRisk.result.toFixed(2)).toBe("-1713.25");

    const incomplete = byProject.get(DEMO_IDS.projects.incomplete)!;
    expect(incomplete.revenue.toFixed(2)).toBe("1500.00");
    expect(incomplete.directCost.toFixed(2)).toBe("900.00");
    expect(incomplete.contributionMargin.toFixed(2)).toBe("600.00");
    expect(incomplete.overhead.toFixed(2)).toBe("234.94");
    expect(incomplete.result.toFixed(2)).toBe("365.06");

    expect(result.currencies).toEqual([
      expect.objectContaining({
        currency: "EUR",
        totalCost: new Decimal("6800"),
        directCost: new Decimal("5500"),
        overheadAllocated: new Decimal("1300"),
        overheadUnallocated: new Decimal("0"),
      }),
    ]);
  });

  it("gives the at-risk project an overdue unpaid invoice", () => {
    const document = dataset.documents.find((row) => row.id === DEMO_IDS.documents.atRisk)!;

    expect(document.dueOn.getTime()).toBeLessThan(ANCHOR.getTime());
    expect(dataset.payments.some((row) => row.documentId === document.id)).toBe(false);
  });

  it("settles the profitable invoice in full", () => {
    const document = dataset.documents.find((row) => row.id === DEMO_IDS.documents.profitable)!;
    const paid = dataset.payments
      .filter((row) => row.documentId === document.id)
      .reduce((sum, row) => sum.plus(row.amount), new Decimal(0));

    expect(paid.toFixed(2)).toBe(document.amount);
    expect(
      dataset.payments
        .filter((row) => row.documentId === document.id)
        .every((row) => row.paidOn.getTime() >= document.issuedOn.getTime()),
    ).toBe(true);
  });

  it("makes the incomplete project a draft estimated entry spanning into next month", () => {
    const entry = dataset.costEntries.find(
      (row) => row.id === DEMO_IDS.costs.incompleteEstimate,
    )!;

    expect(entry.status).toBe("DRAFT");
    expect(entry.actuality).toBe("ESTIMATED");
    expect(entry.projectId).toBe(DEMO_IDS.projects.incomplete);
    expect(entry.periodStart).toEqual(parseDateOnly("2026-12-01"));
    expect(entry.periodEnd).toEqual(parseDateOnly("2027-01-05"));
    expect(
      dataset.costEntries.some(
        (row) => row.projectId === DEMO_IDS.projects.incomplete && row.status === "FINALIZED",
      ),
    ).toBe(false);
    expect(entryState(dataset, entry.id)).toEqual({
      state: "ALLOCATED",
      allocated: "900.00",
      unallocated: "0.00",
    });
  });

  it("keeps two unallocated draft entries, one completely and one partially unallocated", () => {
    expect(entryState(dataset, DEMO_IDS.costs.unallocated)).toEqual({
      state: "UNALLOCATED",
      allocated: "0.00",
      unallocated: "700.00",
    });
    expect(entryState(dataset, DEMO_IDS.costs.partial)).toEqual({
      state: "PARTIAL",
      allocated: "400.00",
      unallocated: "600.00",
    });

    const totalUnallocated = dataset.costEntries.reduce((sum, entry) => {
      const state = entryState(dataset, entry.id);
      return sum.plus(state.unallocated);
    }, new Decimal(0));
    expect(totalUnallocated.toFixed(2)).toBe("1300.00");
  });
});
