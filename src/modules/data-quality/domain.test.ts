import { describe, expect, it } from "vitest";
import {
  capFindings,
  DATA_QUALITY_CATEGORIES,
  DATA_QUALITY_SECTIONS,
  detectorBlockReason,
  MAX_FINDINGS_PER_DETECTOR,
  sortFindings,
  type DataQualityFinding,
} from "./domain";
import type { PermissionAccess } from "@/modules/identity/permissions";

const ALL_MODULES = ["budget", "development", "ai-costs", "micro-business"] as const;

function access(overrides: PermissionAccess["permissionOverrides"] = [], role: PermissionAccess["role"] = "ADMIN"): PermissionAccess {
  return { role, permissionOverrides: overrides };
}

describe("data-quality catalogue", () => {
  it("documents every category with a rule and an honest empty message", () => {
    expect(DATA_QUALITY_SECTIONS.map((section) => section.category)).toEqual([
      ...DATA_QUALITY_CATEGORIES,
    ]);
    for (const section of DATA_QUALITY_SECTIONS) {
      expect(section.label.length).toBeGreaterThan(0);
      expect(section.rule.length).toBeGreaterThan(0);
      expect(section.empty.length).toBeGreaterThan(0);
    }
  });

  it("caps findings at the documented bound and reports truncation", () => {
    const findings: DataQualityFinding[] = Array.from(
      { length: MAX_FINDINGS_PER_DETECTOR + 2 },
      (_, index) => ({
        id: `finding-${index}`,
        category: "stale_sources",
        severity: "warning",
        title: "Titre",
        detail: "Détail",
        href: "/integrations",
        hrefLabel: "Ouvrir",
      }),
    );

    const capped = capFindings(findings);
    expect(capped.findings).toHaveLength(MAX_FINDINGS_PER_DETECTOR);
    expect(capped.truncated).toBe(true);
    expect(capFindings(findings.slice(0, 1)).truncated).toBe(false);
  });

  it("sorts errors before warnings and ties by id", () => {
    const base = {
      category: "stale_sources" as const,
      title: "Titre",
      detail: "Détail",
      href: "/integrations",
      hrefLabel: "Ouvrir",
    };
    const sorted = sortFindings([
      { ...base, id: "b", severity: "warning" },
      { ...base, id: "c", severity: "error" },
      { ...base, id: "a", severity: "warning" },
    ]);
    expect(sorted.map((finding) => finding.id)).toEqual(["c", "a", "b"]);
  });
});

describe("detectorBlockReason", () => {
  it("blocks a member whose developer and financial reads are both denied", () => {
    const denied = access([
      { permission: "read-developer", effect: "DENY" },
      { permission: "read-financial", effect: "DENY" },
    ]);
    for (const category of DATA_QUALITY_CATEGORIES) {
      expect(detectorBlockReason(category, denied, ALL_MODULES, true)).toBe("forbidden");
    }
  });

  it("requires the domain permission even when the module is active", () => {
    const noDeveloper = access([{ permission: "read-developer", effect: "DENY" }]);
    expect(detectorBlockReason("invoice_variance", noDeveloper, ALL_MODULES, true)).toBe("forbidden");
    expect(detectorBlockReason("duplicate_candidates", noDeveloper, ALL_MODULES, true)).toBeNull();
    expect(detectorBlockReason("missing_dimensions", noDeveloper, ALL_MODULES, true)).toBeNull();

    const noFinancial = access([{ permission: "read-financial", effect: "DENY" }]);
    expect(detectorBlockReason("duplicate_candidates", noFinancial, ALL_MODULES, true)).toBe("forbidden");
    expect(detectorBlockReason("invoice_variance", noFinancial, ALL_MODULES, true)).toBeNull();
    expect(detectorBlockReason("missing_dimensions", noFinancial, ALL_MODULES, true)).toBeNull();
  });

  it("reports an inactive module instead of an empty result", () => {
    expect(detectorBlockReason("invoice_variance", access(), ["budget"], true)).toBe("inactive");
    expect(detectorBlockReason("duplicate_candidates", access(), ["development"], true)).toBe("inactive");
    expect(detectorBlockReason("missing_dimensions", access(), ["budget"], true)).toBe("inactive");
    expect(detectorBlockReason("stale_sources", access(), [], true)).toBe("inactive");
  });

  it("allows a section when one permitted domain module is active", () => {
    expect(detectorBlockReason("stale_sources", access(), ["budget"], true)).toBeNull();
    expect(detectorBlockReason("stale_sources", access(), ["development"], true)).toBeNull();
    expect(detectorBlockReason("incomplete_periods", access(), ["ai-costs"], true)).toBeNull();
    expect(
      detectorBlockReason("missing_dimensions", access(), ["micro-business", "development"], true),
    ).toBeNull();
  });

  it("blocks bank-only detectors for a member without personal-scope access", () => {
    expect(detectorBlockReason("stale_sources", access(), ["budget"], false)).toBe("forbidden");
    expect(detectorBlockReason("incomplete_periods", access(), ["budget"], false)).toBe("forbidden");
    expect(detectorBlockReason("stale_sources", access(), ["development"], false)).toBeNull();
  });
});
