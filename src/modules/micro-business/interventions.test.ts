import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { ProfitabilityInputs } from "@/modules/profitability/rules";
import type { BillingRateRecord, InternalCostRateRecord } from "./rates";
import type { RevenueDocumentRecord } from "./revenue";
import type { ProjectMapping } from "./mapping";
import {
  buildCommercialInterventions,
  buildInterventionDraft,
  COMMERCIAL_INTERVENTION_KIND,
  INTERVENTION_WINDOW_DAYS,
  parseInterventionAction,
  parseInterventionEvidence,
  parseInterventionPreviousState,
  type InterventionInput,
  type InterventionProjectInput,
  type InterventionPullRequestInput,
  type InterventionReworkSignalInput,
} from "./interventions";

/**
 * Commercial intervention rules (M17-05): thresholds, sparse/missing data, window,
 * currencies and draft wording. Fictitious data only.
 */

const AS_OF = new Date("2026-12-15T10:00:00.000Z"); // window: 2026-09-17 .. 2026-12-15 (90 days)
const PERIOD_KEY = "2026-12";

function project(overrides: Partial<InterventionProjectInput> = {}): InterventionProjectInput {
  return {
    id: "p1",
    name: "Projet Alpha",
    clientId: "c1",
    clientName: "Client Un",
    billingModel: "FIXED_PRICE",
    currency: "EUR",
    archived: false,
    ...overrides,
  };
}

function invoice(overrides: Partial<RevenueDocumentRecord> = {}): RevenueDocumentRecord {
  return {
    id: "doc-1",
    kind: "INVOICE",
    projectId: "p1",
    projectName: "Projet Alpha",
    clientId: "c1",
    clientName: "Client Un",
    currency: "EUR",
    amount: new Decimal("1000.00"),
    issuedOn: new Date("2026-10-01T00:00:00.000Z"),
    dueOn: new Date("2026-10-01T00:00:00.000Z"),
    recognizedOn: null,
    recognizedAmount: null,
    notes: null,
    creditNoteFor: null,
    creditedBy: [],
    payments: [],
    refunds: [],
    writeOffs: [],
    ...overrides,
  };
}

function billingRate(overrides: Partial<BillingRateRecord> = {}): BillingRateRecord {
  return {
    id: "br-1",
    clientId: "c1",
    clientName: "Client Un",
    year: 2026,
    month: 1,
    hourlyRate: new Decimal("50.00"),
    currency: "EUR",
    ...overrides,
  };
}

function internalRate(overrides: Partial<InternalCostRateRecord> = {}): InternalCostRateRecord {
  return {
    id: "ir-1",
    year: 2026,
    month: 1,
    hourlyRate: new Decimal("60.00"),
    currency: "EUR",
    ...overrides,
  };
}

function mapping(overrides: Partial<ProjectMapping> = {}): ProjectMapping {
  return {
    id: "m1",
    projectId: "p1",
    repository: "acme/api",
    selector: "REPOSITORY",
    value: "",
    ...overrides,
  };
}

function pullRequest(overrides: Partial<InterventionPullRequestInput> = {}): InterventionPullRequestInput {
  return {
    repository: "acme/api",
    providerUpdatedAt: new Date("2026-11-10T10:00:00.000Z"),
    reviewsCount: 3,
    commitsCount: 2,
    firstReviewAt: new Date("2026-11-02T10:00:00.000Z"),
    reviews: [
      { state: "CHANGES_REQUESTED" },
      { state: "CHANGES_REQUESTED" },
      { state: "CHANGES_REQUESTED" },
    ],
    commits: [
      { committedAt: new Date("2026-11-01T10:00:00.000Z") },
      { committedAt: new Date("2026-11-03T10:00:00.000Z") },
      { committedAt: new Date("2026-11-04T10:00:00.000Z") },
    ],
    ...overrides,
  };
}

function signal(overrides: Partial<InterventionReworkSignalInput> = {}): InterventionReworkSignalInput {
  return {
    kind: "REVERT",
    url: "https://example.test/revert/1",
    createdAt: new Date("2026-11-10T10:00:00.000Z"),
    repositories: ["acme/api"],
    ...overrides,
  };
}

function scopeInputs(revenue: string, directCost: string): ProfitabilityInputs {
  return {
    projects: [{ id: "p1", name: "Projet Alpha" }],
    revenueDocuments: [
      {
        projectId: "p1",
        currency: "EUR",
        kind: "INVOICE",
        amount: new Decimal(revenue),
        issuedOn: new Date("2026-10-01T00:00:00.000Z"),
        recognizedOn: null,
        recognizedAmount: null,
      },
    ],
    costEntries:
      directCost === "0"
        ? []
        : [
            {
              amount: new Decimal(directCost),
              currency: "EUR",
              periodStart: new Date("2026-10-15T00:00:00.000Z"),
              projectId: "p1",
              allocations: [],
            },
          ],
  };
}

function build(overrides: Partial<InterventionInput> = {}) {
  return buildCommercialInterventions({
    asOf: AS_OF,
    periodKey: PERIOD_KEY,
    projects: [project()],
    clients: [{ id: "c1", name: "Client Un", archived: false }],
    mappings: [mapping()],
    billingRates: [],
    internalRates: [],
    revenueDocuments: [],
    profitabilityInputs: null,
    pullRequests: [],
    reworkSignals: [],
    includeAgents: true,
    ...overrides,
  });
}

describe("SCOPE_REVIEW", () => {
  it("fires below 20 % contribution margin and cites its evidence", () => {
    const result = build({
      profitabilityInputs: scopeInputs("1000.00", "850.00"),
      revenueDocuments: [invoice({ dueOn: new Date("2026-12-31T00:00:00.000Z") })],
    });

    expect(result.recommendations).toHaveLength(1);
    const [rec] = result.recommendations;
    expect(rec.kind).toBe(COMMERCIAL_INTERVENTION_KIND);
    expect(rec.subjectKey).toBe("SCOPE_REVIEW|p1|EUR");
    expect(rec.intervention).toBe("SCOPE_REVIEW");
    expect(rec.confidence).toBe("LOW");
    expect(rec.proposedAction).toMatchObject({
      type: COMMERCIAL_INTERVENTION_KIND,
      intervention: "SCOPE_REVIEW",
      subjectId: "p1",
      currency: "EUR",
      observedValue: "15.0",
    });
    expect(rec.evidence).toMatchObject({
      type: "SCOPE_REVIEW",
      window: { from: "2026-09-17", to: "2026-12-15", days: INTERVENTION_WINDOW_DAYS },
      thresholds: { marginPercent: "20" },
      revenue: "1000.00",
      directCost: "850.00",
      contributionMargin: "150.00",
      marginPercent: "15.0",
      revenueDocuments: 1,
      costEntries: 1,
    });
  });

  it("does not fire at exactly 20 %, without revenue, or for archived/non-billable projects", () => {
    expect(
      build({
        profitabilityInputs: scopeInputs("1000.00", "800.00"),
        revenueDocuments: [invoice({ dueOn: new Date("2026-12-31T00:00:00.000Z") })],
      }).recommendations,
    ).toEqual([]);

    expect(
      build({
        profitabilityInputs: scopeInputs("0", "100"),
        revenueDocuments: [],
      }).recommendations,
    ).toEqual([]);

    expect(
      build({
        projects: [project({ archived: true })],
        profitabilityInputs: scopeInputs("1000.00", "850.00"),
      }).recommendations,
    ).toEqual([]);

    expect(
      build({
        projects: [project({ billingModel: "INTERNAL" })],
        profitabilityInputs: scopeInputs("1000.00", "850.00"),
      }).recommendations,
    ).toEqual([]);
  });

  it("raises confidence with the number of recognised invoices", () => {
    const futureDue = new Date("2026-12-31T00:00:00.000Z");
    const documents = [1, 2, 3].map((index) =>
      invoice({ id: `doc-${index}`, amount: new Decimal("300.00"), dueOn: futureDue }),
    );
    const three = build({
      profitabilityInputs: scopeInputs("900.00", "800.00"),
      revenueDocuments: documents,
    });
    expect(three.recommendations[0].confidence).toBe("MEDIUM");

    const ten = build({
      profitabilityInputs: scopeInputs("1000.00", "850.00"),
      revenueDocuments: Array.from({ length: 10 }, (_, index) =>
        invoice({ id: `doc-${index}`, amount: new Decimal("100.00"), dueOn: futureDue }),
      ),
    });
    expect(ten.recommendations[0].confidence).toBe("HIGH");
  });
});

describe("RATE_REVIEW", () => {
  it("fires when the billing rate is strictly below the internal cost rate in the same currency", () => {
    const result = build({
      billingRates: [billingRate()],
      internalRates: [internalRate()],
    });

    expect(result.recommendations).toHaveLength(1);
    const [rec] = result.recommendations;
    expect(rec.subjectKey).toBe("RATE_REVIEW|c1|EUR");
    expect(rec.intervention).toBe("RATE_REVIEW");
    expect(rec.confidence).toBe("MEDIUM");
    expect(rec.proposedAction).toMatchObject({
      subjectId: "c1",
      currency: "EUR",
      observedValue: "16.7",
    });
    expect(rec.evidence).toMatchObject({
      type: "RATE_REVIEW",
      clientId: "c1",
      clientName: "Client Un",
      monthKey: "2026-12",
      currency: "EUR",
      billingRate: "50.00",
      internalCostRate: "60.00",
      difference: "10.00",
      belowPercent: "16.7",
    });
  });

  it("does not fire on equal/greater billing rate, currency mismatch, or archived records", () => {
    expect(
      build({ billingRates: [billingRate({ hourlyRate: new Decimal("60") })], internalRates: [internalRate()] })
        .recommendations,
    ).toEqual([]);
    expect(
      build({ billingRates: [billingRate({ currency: "USD" })], internalRates: [internalRate()] })
        .recommendations,
    ).toEqual([]);
    expect(
      build({
        clients: [{ id: "c1", name: "Client Un", archived: true }],
        billingRates: [billingRate()],
        internalRates: [internalRate()],
      }).recommendations,
    ).toEqual([]);
    expect(
      build({
        projects: [project({ billingModel: "NON_BILLABLE" })],
        billingRates: [billingRate()],
        internalRates: [internalRate()],
      }).recommendations,
    ).toEqual([]);
  });

  it("uses the rate in force for the current month", () => {
    const result = build({
      billingRates: [
        billingRate(),
        billingRate({ id: "br-2", year: 2026, month: 11, hourlyRate: new Decimal("70") }),
      ],
      internalRates: [internalRate()],
    });

    expect(result.recommendations).toEqual([]);
  });
});

describe("BILLING_ACTION", () => {
  it("fires on an invoice overdue by at least 30 days and sums its outstanding balance", () => {
    const result = build({
      revenueDocuments: [
        invoice({
          payments: [
            { id: "pay-1", amount: new Decimal("200.00"), paidOn: new Date("2026-11-01T00:00:00.000Z") },
          ],
        }),
      ],
    });

    expect(result.recommendations).toHaveLength(1);
    const [rec] = result.recommendations;
    expect(rec.subjectKey).toBe("BILLING_ACTION|p1|EUR");
    expect(rec.confidence).toBe("LOW");
    expect(rec.proposedAction.observedValue).toBe("800.00");
    expect(rec.evidence).toMatchObject({
      type: "BILLING_ACTION",
      thresholds: { overdueMinDays: 30 },
      overdueInvoiceCount: 1,
      totalOutstanding: "800.00",
      maxOverdueDays: 75,
      asOf: "2026-12-15",
      currency: "EUR",
    });
  });

  it("respects the 30-day boundary and ignores paid or under-threshold invoices", () => {
    const at29 = build({
      revenueDocuments: [invoice({ dueOn: new Date("2026-11-16T00:00:00.000Z") })],
    });
    expect(at29.recommendations).toEqual([]);

    const at30 = build({
      revenueDocuments: [invoice({ dueOn: new Date("2026-11-15T00:00:00.000Z") })],
    });
    expect(at30.recommendations).toHaveLength(1);

    const paid = build({
      revenueDocuments: [
        invoice({
          payments: [
            { id: "pay-1", amount: new Decimal("1000.00"), paidOn: new Date("2026-11-01T00:00:00.000Z") },
          ],
        }),
      ],
    });
    expect(paid.recommendations).toEqual([]);
  });

  it("keeps currencies apart", () => {
    const result = build({
      revenueDocuments: [
        invoice(),
        invoice({ id: "doc-2", currency: "USD", amount: new Decimal("500.00") }),
      ],
    });
    expect(result.recommendations.map((rec) => rec.subjectKey)).toEqual([
      "BILLING_ACTION|p1|EUR",
      "BILLING_ACTION|p1|USD",
    ]);
  });
});

describe("CHANGE_REQUEST", () => {
  it("fires with at least two extra review cycles and cites the samples", () => {
    const result = build({ pullRequests: [pullRequest()] });

    expect(result.recommendations).toHaveLength(1);
    const [rec] = result.recommendations;
    expect(rec.subjectKey).toBe("CHANGE_REQUEST|p1");
    expect(rec.confidence).toBe("LOW");
    expect(rec.proposedAction.observedValue).toBe("2");
    expect(rec.evidence).toMatchObject({
      type: "CHANGE_REQUEST",
      thresholds: { minExtraCycles: 2 },
      extraCycles: 2,
      repeatedPrs: 1,
      reworkCommits: 2,
      reworkUnknownPrs: 0,
      window: { from: "2026-09-17", to: "2026-12-15", days: 90 },
    });
  });

  it("does not fire for a single cycle, partial lists, unmapped repos or outside the window", () => {
    expect(
      build({
        pullRequests: [
          pullRequest({
            reviewsCount: 2,
            reviews: [{ state: "CHANGES_REQUESTED" }, { state: "APPROVED" }],
          }),
        ],
      }).recommendations,
    ).toEqual([]);

    expect(
      build({
        pullRequests: [
          pullRequest({
            reviewsCount: 4,
            reviews: [
              { state: "CHANGES_REQUESTED" },
              { state: "CHANGES_REQUESTED" },
            ],
          }),
        ],
      }).recommendations,
    ).toEqual([]);

    expect(build({ pullRequests: [pullRequest()], mappings: [] }).recommendations).toEqual([]);
    expect(
      build({
        pullRequests: [pullRequest({ repository: "acme/other" })],
      }).recommendations,
    ).toEqual([]);
    expect(
      build({
        pullRequests: [
          pullRequest({ providerUpdatedAt: new Date("2026-12-16T00:00:00.000Z") }),
        ],
      }).recommendations,
    ).toEqual([]);
  });

  it("counts truncated commits as unknown rework and sums across repeated PRs", () => {
    const result = build({
      pullRequests: [
        pullRequest({ providerUpdatedAt: new Date("2026-10-01T00:00:00.000Z") }),
        pullRequest({
          providerUpdatedAt: new Date("2026-11-01T00:00:00.000Z"),
          reviewsCount: 2,
          reviews: [{ state: "CHANGES_REQUESTED" }, { state: "CHANGES_REQUESTED" }],
          commitsCount: 5,
          commits: [{ committedAt: new Date("2026-11-03T00:00:00.000Z") }],
        }),
      ],
    });

    const [rec] = result.recommendations;
    expect(rec.evidence).toMatchObject({
      extraCycles: 3,
      repeatedPrs: 2,
      reworkUnknownPrs: 1,
      reworkCommits: 2,
    });
    expect(rec.confidence).toBe("LOW");
  });
});

describe("DELIVERY_INTERVENTION", () => {
  it("fires with two distinct mapped rework signals", () => {
    const result = build({
      reworkSignals: [
        signal(),
        signal({
          kind: "DEFECT",
          url: "https://example.test/defect/2",
          createdAt: new Date("2026-11-20T10:00:00.000Z"),
        }),
      ],
    });

    expect(result.recommendations).toHaveLength(1);
    const [rec] = result.recommendations;
    expect(rec.subjectKey).toBe("DELIVERY_INTERVENTION|p1");
    expect(rec.proposedAction.observedValue).toBe("2");
    expect(rec.evidence).toMatchObject({
      type: "DELIVERY_INTERVENTION",
      thresholds: { minDistinctSignals: 2 },
      distinctSignals: 2,
      revertSignals: 1,
      defectSignals: 1,
      rollbackSignals: 0,
    });
  });

  it("deduplicates identical signal URLs, ignores unmapped/outside signals and agents-off", () => {
    expect(
      build({
        reworkSignals: [signal(), signal({ createdAt: new Date("2026-12-01T00:00:00.000Z") })],
      }).recommendations,
    ).toEqual([]);

    expect(
      build({
        reworkSignals: [
          signal(),
          signal({ repositories: [] }),
          signal({ url: "https://example.test/revert/2", repositories: ["other/repo"] }),
        ],
      }).recommendations,
    ).toEqual([]);

    expect(
      build({
        includeAgents: false,
        reworkSignals: [
          signal(),
          signal({ url: "https://example.test/revert/2" }),
        ],
      }).recommendations,
    ).toEqual([]);

    expect(
      build({
        reworkSignals: [
          signal({ createdAt: new Date("2026-09-16T23:59:59.000Z") }),
          signal({ url: "https://example.test/revert/2", createdAt: new Date("2026-09-17T00:00:00.000Z") }),
          signal({ url: "https://example.test/revert/3", createdAt: new Date("2026-12-15T23:59:59.000Z") }),
        ],
      }).recommendations,
    ).toHaveLength(1);
  });
});

describe("decisions and draft wording", () => {
  function allSuggestions() {
    return build({
      profitabilityInputs: scopeInputs("1000.00", "850.00"),
      revenueDocuments: [invoice()],
      billingRates: [billingRate()],
      internalRates: [internalRate()],
      pullRequests: [pullRequest()],
      reworkSignals: [
        signal(),
        signal({ kind: "DEFECT", url: "https://example.test/defect/2" }),
      ],
    }).recommendations;
  }

  it("hides keys with a current decision and sorts deterministically", () => {
    const result = build({
      profitabilityInputs: scopeInputs("1000.00", "850.00"),
      revenueDocuments: [invoice({ dueOn: new Date("2026-12-31T00:00:00.000Z") })],
      billingRates: [billingRate()],
      internalRates: [internalRate()],
      decidedKeys: new Set(["SCOPE_REVIEW|p1|EUR"]),
    });
    expect(result.recommendations.map((rec) => rec.intervention)).toEqual(["RATE_REVIEW"]);
  });

  it("generates neutral drafts, never sends, and keeps internal rates out of the client body", () => {
    const recommendations = allSuggestions();
    expect(recommendations).toHaveLength(5);
    const forbidden = /conseil|fiscal|investissement|rendement|garanti|impôt|juridique|envoyé automatiquement/i;

    for (const recommendation of recommendations) {
      const draft = buildInterventionDraft(recommendation);
      expect(draft.kind).toBe(
        recommendation.intervention === "CHANGE_REQUEST" ? "CHANGE_REQUEST" : "NOTE",
      );
      expect(draft.title.length).toBeGreaterThan(0);
      expect(draft.body).toContain("aucun envoi automatique");
      expect(draft.body).not.toMatch(forbidden);
      expect(draft.body).not.toContain("Agent");
      expect(draft.body).not.toContain("http");
    }

    const rate = recommendations.find((rec) => rec.intervention === "RATE_REVIEW")!;
    const rateDraft = buildInterventionDraft(rate);
    expect(rateDraft.body).not.toContain("50.00");
    expect(rateDraft.body).not.toContain("60.00");

    const scope = recommendations.find((rec) => rec.intervention === "SCOPE_REVIEW")!;
    const scopeDraft = buildInterventionDraft(scope);
    expect(scopeDraft.body).not.toContain("850.00");
    expect(scopeDraft.body).not.toContain("150.00");

    const change = recommendations.find((rec) => rec.intervention === "CHANGE_REQUEST")!;
    const changeDraft = buildInterventionDraft(change);
    expect(changeDraft.body).toContain("2026-09-17");
    expect(changeDraft.body).toContain("2 cycle(s)");
  });

  it("parses stored actions, evidence and previous states", () => {
    const [recommendation] = allSuggestions();
    expect(parseInterventionAction(recommendation.proposedAction)).toEqual(
      recommendation.proposedAction,
    );
    expect(parseInterventionAction({ ...recommendation.proposedAction, observedValue: "" })).toBeNull();
    expect(parseInterventionEvidence(recommendation.evidence)).toEqual(recommendation.evidence);
    expect(parseInterventionEvidence({ type: "SCOPE_REVIEW" })).toBeNull();
    expect(parseInterventionPreviousState({ createdDraftId: "draft-1" })).toEqual({
      createdDraftId: "draft-1",
    });
    expect(parseInterventionPreviousState({})).toBeNull();
  });
});
