import { describe, expect, it } from "vitest";
import {
  CONFIDENCE_LABELS,
  SUGGESTION_EVIDENCE_LABELS,
  matchProjectByMetadata,
  metadataProjectReference,
  normalizeMatchText,
  suggestProjects,
  type MatchingProject,
} from "./billing-matching";

function project(overrides: Partial<MatchingProject> = {}): MatchingProject {
  return {
    id: "p-1",
    name: "Refonte Acme",
    billingModel: "FIXED_PRICE",
    currency: "EUR",
    clientName: "Studio Lumen",
    startDate: null,
    endDate: null,
    archived: false,
    ...overrides,
  };
}

describe("metadata project reference", () => {
  it("reads the trimmed project_ref value and ignores other keys or blank values", () => {
    expect(metadataProjectReference({ project_ref: "  ACME-1  " })).toBe("ACME-1");
    expect(metadataProjectReference({ project_ref: "   " })).toBeNull();
    expect(metadataProjectReference({ project_ref: 42 })).toBeNull();
    expect(metadataProjectReference({ other: "ACME-1" })).toBeNull();
    expect(metadataProjectReference(null)).toBeNull();
  });

  it("matches exactly, case-sensitively, against the project reference only", () => {
    const projects = [
      { id: "p-1", billingReference: "ACME-1" },
      { id: "p-2", billingReference: "acme-1" },
      { id: "p-3", billingReference: null },
    ];
    expect(matchProjectByMetadata({ project_ref: "ACME-1" }, projects)).toEqual({
      key: "project_ref",
      value: "ACME-1",
      projectId: "p-1",
    });
    expect(matchProjectByMetadata({ project_ref: "ACM" }, projects)).toBeNull();
    expect(matchProjectByMetadata({ project_ref: "ACME-2" }, projects)).toBeNull();
    expect(matchProjectByMetadata({}, projects)).toBeNull();
  });

  it("refuses an ambiguous metadata match instead of guessing", () => {
    const projects = [
      { id: "p-1", billingReference: "ACME-1" },
      { id: "p-2", billingReference: "ACME-1 " },
    ];
    expect(matchProjectByMetadata({ project_ref: "ACME-1" }, projects)).toBeNull();
  });
});

describe("suggestProjects", () => {
  const invoice = {
    currency: "EUR",
    issuedAt: new Date("2026-10-15T10:00:00Z"),
    lineDescriptions: ["Développement refonte acme — sprint 4", null],
  };

  it("scores client name and project name cited in lines, then currency and period", () => {
    const suggestions = suggestProjects({
      invoice,
      customerName: "Studio  Lumen",
      projects: [
        project({
          startDate: new Date("2026-10-01T00:00:00Z"),
          endDate: new Date("2026-10-31T00:00:00Z"),
        }),
      ],
    });

    expect(suggestions).toEqual([
      {
        projectId: "p-1",
        projectName: "Refonte Acme",
        score: 100,
        confidence: "HIGH",
        evidence: [
          { code: "CLIENT_NAME_EXACT", points: 50 },
          { code: "PROJECT_NAME_IN_LINES", points: 30 },
          { code: "CURRENCY_MATCH", points: 10 },
          { code: "PERIOD_MATCH", points: 10 },
        ],
      },
    ]);
  });

  it("ranks candidates deterministically by score, then name, then id", () => {
    const suggestions = suggestProjects({
      invoice: { currency: "EUR", issuedAt: null, lineDescriptions: ["Refonte Acme"] },
      customerName: "Studio Lumen",
      projects: [
        project({ id: "p-b", name: "Refonte Acme", clientName: "Autre" }),
        project({ id: "p-a", name: "Refonte Acme", clientName: "Autre", currency: "USD" }),
        project({ id: "p-high", name: "Refonte Acme", clientName: "Studio Lumen" }),
      ],
    });

    expect(suggestions.map((item) => [item.projectId, item.score, item.confidence])).toEqual([
      ["p-high", 90, "HIGH"],
      ["p-b", 40, "MEDIUM"],
      ["p-a", 30, "LOW"],
    ]);
    expect(suggestions[0].evidence.map((item) => item.code)).toEqual([
      "CLIENT_NAME_EXACT",
      "PROJECT_NAME_IN_LINES",
      "CURRENCY_MATCH",
    ]);
  });

  it("suggests a client's projects when the customer name matches exactly after normalisation", () => {
    const suggestions = suggestProjects({
      invoice: { currency: "USD", issuedAt: null, lineDescriptions: [] },
      customerName: "studio lumen",
      projects: [project()],
    });
    expect(suggestions).toEqual([
      {
        projectId: "p-1",
        projectName: "Refonte Acme",
        score: 50,
        confidence: "MEDIUM",
        evidence: [{ code: "CLIENT_NAME_EXACT", points: 50 }],
      },
    ]);
  });

  it("needs a strong signal: currency and dates alone never suggest every project", () => {
    const suggestions = suggestProjects({
      invoice: { currency: "EUR", issuedAt: invoice.issuedAt, lineDescriptions: [] },
      customerName: "Unknown Customer",
      projects: [
        project({
          clientName: "Studio Lumen",
          startDate: new Date("2026-10-01T00:00:00Z"),
          endDate: new Date("2026-10-31T00:00:00Z"),
        }),
      ],
    });
    expect(suggestions).toEqual([]);
  });

  it("excludes archived, non-billable and dismissed projects", () => {
    const suggestions = suggestProjects({
      invoice: { currency: "EUR", issuedAt: null, lineDescriptions: ["Refonte Acme"] },
      customerName: "Studio Lumen",
      projects: [
        project({ id: "p-archived", archived: true }),
        project({ id: "p-internal", billingModel: "INTERNAL" }),
        project({ id: "p-nonbillable", billingModel: "NON_BILLABLE" }),
        project({ id: "p-dismissed" }),
        project({ id: "p-kept", name: "Autre projet" }),
      ],
      dismissedProjectIds: new Set(["p-dismissed"]),
    });
    expect(suggestions.map((item) => item.projectId)).toEqual(["p-kept"]);
  });

  it("matches only whole-token phrases of the project name in line descriptions", () => {
    const suggestions = suggestProjects({
      invoice: { currency: "EUR", issuedAt: null, lineDescriptions: ["Refonte — saison"] },
      customerName: null,
      projects: [project({ name: "Refonte", clientName: null })],
    });
    expect(suggestions.map((item) => item.evidence[0])).toEqual([{ code: "PROJECT_NAME_IN_LINES", points: 30 }]);

    const partial = suggestProjects({
      invoice: { currency: "EUR", issuedAt: null, lineDescriptions: ["Réfection"] },
      customerName: null,
      projects: [project({ name: "Refonte", clientName: null })],
    });
    expect(partial).toEqual([]);
  });

  it("handles period bounds inclusively and with open ends", () => {
    const bounds = suggestProjects({
      invoice: { currency: "EUR", issuedAt: new Date("2026-10-31T23:59:00Z"), lineDescriptions: [] },
      customerName: "Studio Lumen",
      projects: [
        project({
          id: "p-in",
          startDate: new Date("2026-10-01T00:00:00Z"),
          endDate: new Date("2026-10-31T00:00:00Z"),
        }),
        project({
          id: "p-out",
          startDate: new Date("2026-11-01T00:00:00Z"),
          endDate: new Date("2026-11-30T00:00:00Z"),
        }),
      ],
    });
    const byId = new Map(bounds.map((item) => [item.projectId, item]));
    expect(byId.get("p-in")!.evidence.map((item) => item.code)).toContain("PERIOD_MATCH");
    expect(byId.get("p-out")!.evidence.map((item) => item.code)).not.toContain("PERIOD_MATCH");
  });

  it("labels every evidence code and confidence band", () => {
    expect(Object.keys(SUGGESTION_EVIDENCE_LABELS).sort()).toEqual([
      "CLIENT_NAME_EXACT",
      "CURRENCY_MATCH",
      "PERIOD_MATCH",
      "PROJECT_NAME_IN_LINES",
    ]);
    expect(CONFIDENCE_LABELS).toEqual({ HIGH: "Élevée", MEDIUM: "Moyenne", LOW: "Faible" });
    expect(normalizeMatchText("  Studio   LUMEN ")).toBe("studio lumen");
  });
});
