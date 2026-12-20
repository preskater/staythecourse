import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { ProjectMapping } from "./mapping";
import {
  calculateUnbilledWork,
  unbilledDecisionInputSchema,
  unbilledDraftLabel,
  unbilledWindow,
  type UnbilledDecisionRecord,
  type UnbilledInputs,
  type UnbilledMergedPullRequest,
} from "./unbilled";

const d = parseDateOnly;
const AS_OF = d("2026-06-30");

function mapping(
  projectId: string,
  repository: string,
  selector: ProjectMapping["selector"],
  value = "",
): ProjectMapping {
  return { id: `m-${projectId}-${repository}-${selector}-${value}`, projectId, repository, selector, value };
}

function pr(
  id: string,
  repository: string,
  number: number,
  mergedOn: string,
  extra: Partial<UnbilledMergedPullRequest> = {},
): UnbilledMergedPullRequest {
  return {
    id,
    repository,
    number,
    title: `Pull request ${number}`,
    url: `https://example.test/${repository}/pull/${number}`,
    mergedOn: d(mergedOn),
    branch: "main",
    paths: [],
    ...extra,
  };
}

function invoice(
  id: string,
  projectId: string,
  issuedOn: string,
  kind: "INVOICE" | "CREDIT_NOTE" = "INVOICE",
): UnbilledInputs["invoices"][number] {
  return { id, projectId, kind, issuedOn: d(issuedOn), amount: new Decimal("100.00"), currency: "EUR" };
}

function decision(
  id: string,
  projectId: string,
  periodMonth: string,
  action: UnbilledDecisionRecord["action"],
  createdAt: string,
  extra: Partial<UnbilledDecisionRecord> = {},
): UnbilledDecisionRecord {
  return {
    id,
    projectId,
    periodMonth,
    action,
    invoiceId: null,
    reason: null,
    createdBy: "user-1",
    createdAt: new Date(`${createdAt}T10:00:00.000Z`),
    ...extra,
  };
}

/**
 * Fictitious scenario: as-of 2026-06-30, window 2025-07..2026-06.
 *
 * Mappings: whole repository "acme/app" -> P1 (fixed price), folder "billing" in the
 * same repository -> P2 (T&M); "acme/web" -> P3 (retainer); "acme/internal" -> P4
 * (internal); "acme/bono" -> P5 (non-billable); "acme/old" -> P6 (archived billable).
 */
const input: UnbilledInputs = {
  projects: [
    { id: "P1", name: "Refonte", billingModel: "FIXED_PRICE", archived: false },
    { id: "P2", name: "Audit", billingModel: "TIME_AND_MATERIALS", archived: false },
    { id: "P3", name: "Retainer", billingModel: "RETAINER", archived: false },
    { id: "P4", name: "Interne", billingModel: "INTERNAL", archived: false },
    { id: "P5", name: "ProBono", billingModel: "NON_BILLABLE", archived: false },
    { id: "P6", name: "Archive", billingModel: "FIXED_PRICE", archived: true },
  ],
  mappings: [
    mapping("P1", "acme/app", "REPOSITORY"),
    mapping("P2", "acme/app", "PATH_PREFIX", "billing"),
    mapping("P3", "acme/web", "REPOSITORY"),
    mapping("P4", "acme/internal", "REPOSITORY"),
    mapping("P5", "acme/bono", "REPOSITORY"),
    mapping("P6", "acme/old", "REPOSITORY"),
  ],
  pullRequests: [
    // Folder mapping wins over the whole-repository mapping -> P2, June, covered below.
    pr("pr-1", "acme/app", 1, "2026-06-10", { paths: ["billing/invoice.ts"] }),
    // Whole repository -> P1, June, covered below (invoice issued before the merge).
    pr("pr-2", "acme/app", 2, "2026-06-20", { paths: ["src/foo.ts"] }),
    // Credit note in the same month does not cover: P3 May stays open.
    pr("pr-3", "acme/web", 4, "2026-05-05"),
    // Retainer invoice in the same month covers April.
    pr("pr-11", "acme/web", 8, "2026-04-12"),
    // Non-billable and unmapped: never flagged.
    pr("pr-4", "acme/internal", 5, "2026-06-01"),
    pr("pr-12", "acme/bono", 7, "2026-06-03"),
    pr("pr-5", "acme/unknown", 6, "2026-06-02"),
    // Archived but billable: flagged in April, handled by a link decision.
    pr("pr-6", "acme/old", 7, "2026-04-15"),
    // Outside the window (before the first month, and after the as-of day).
    pr("pr-7", "acme/app", 9, "2025-06-30"),
    pr("pr-9", "acme/app", 10, "2026-07-01"),
    // First month of the window is still examined.
    pr("pr-8", "acme/app", 11, "2025-07-01", { paths: ["src/x.ts"] }),
    // March: only a February invoice exists, so the month is not covered.
    pr("pr-10", "acme/app", 3, "2026-03-10", { paths: ["src/bar.ts"] }),
  ],
  invoices: [
    // Same month as both P1 (before merge) and P2 (after merge): both covered.
    invoice("inv-1", "P1", "2026-06-05"),
    invoice("inv-2", "P2", "2026-06-30"),
    // Credit note only: never covers.
    invoice("cn-1", "P3", "2026-05-20", "CREDIT_NOTE"),
    // Retainer invoice covering April for P3.
    invoice("inv-3", "P3", "2026-04-10"),
    // February invoice does not cover March.
    invoice("inv-4", "P1", "2026-02-10"),
    // Issued after the as-of day: ignored.
    invoice("inv-6", "P1", "2026-07-02"),
  ],
  decisions: [
    decision("d-1", "P1", "2026-03", "DISMISS", "2026-06-01", { reason: "Déjà réglé hors facture" }),
    // Same tie-break: the newer record wins.
    decision("d-2", "P1", "2026-03", "DRAFT_BILLING", "2026-06-10"),
    decision("d-3", "P6", "2026-04", "LINK_INVOICE", "2026-06-05", { invoiceId: "inv-4" }),
  ],
};

describe("calculateUnbilledWork — detection", () => {
  const result = calculateUnbilledWork(input, AS_OF);

  it("examines the last twelve calendar months ending with the as-of month", () => {
    expect(result.window).toEqual({ fromMonth: "2025-07", toMonth: "2026-06" });
  });

  it("flags only uncovered merged months of billable projects, grouped by project and month", () => {
    // P1 June covered by inv-1, P2 June covered by inv-2 (path mapping wins), P3 April
    // covered by inv-3; P3 May is not covered by the credit note; P1 March only has a
    // February invoice; P6 April (archived, still billable); P1 July 2025.
    expect(result.findings.map((finding) => [finding.projectName, finding.monthKey])).toEqual([
      ["Retainer", "2026-05"],
      ["Archive", "2026-04"],
      ["Refonte", "2026-03"],
      ["Refonte", "2025-07"],
    ]);
  });

  it("keeps evidence with its mapping rule, sorted chronologically", () => {
    const retainer = result.findings.find((finding) => finding.projectName === "Retainer")!;
    expect(retainer.evidence).toEqual([
      expect.objectContaining({
        pullRequestId: "pr-3",
        repository: "acme/web",
        number: 4,
        rule: { selector: "REPOSITORY", value: "" },
      }),
    ]);

    const archive = result.findings.find((finding) => finding.projectName === "Archive")!;
    expect(archive.evidence[0].rule).toEqual({ selector: "REPOSITORY", value: "" });
  });

  it("attaches the latest decision for each project and month, leaving the rest open", () => {
    const march = result.findings.find((finding) => finding.monthKey === "2026-03")!;
    expect(march.decision?.id).toBe("d-2");
    expect(march.decision?.action).toBe("DRAFT_BILLING");
    expect(march.draftLabel).toBe("Prestation — Refonte — mars 2026");

    const archive = result.findings.find((finding) => finding.projectName === "Archive")!;
    expect(archive.decision?.action).toBe("LINK_INVOICE");
    expect(archive.decision?.invoiceId).toBe("inv-4");

    const retainer = result.findings.find((finding) => finding.projectName === "Retainer")!;
    expect(retainer.decision).toBeNull();
  });

  it("counts what was skipped, never attributing by guess", () => {
    // Non-billable: Internal and ProBono. Unmapped: acme/unknown.
    // Outside window: 2025-06-30 and 2026-07-01.
    expect(result.skipped).toEqual({ outsideWindow: 2, unmapped: 1, nonBillable: 2 });
  });

  it("keeps a project with several merged pull requests in one finding", () => {
    const withTwo = calculateUnbilledWork(
      {
        ...input,
        invoices: [],
        decisions: [],
        pullRequests: [
          pr("b", "acme/app", 12, "2026-06-20", { paths: ["src/b.ts"] }),
          pr("a", "acme/app", 13, "2026-06-05", { paths: ["src/a.ts"] }),
        ],
      },
      AS_OF,
    );
    expect(withTwo.findings).toHaveLength(1);
    expect(withTwo.findings[0].evidence.map((row) => row.pullRequestId)).toEqual(["a", "b"]);
  });

  it("breaks a same-instant decision tie deterministically by id", () => {
    const tied = calculateUnbilledWork(
      {
        projects: [{ id: "P1", name: "Refonte", billingModel: "FIXED_PRICE", archived: false }],
        mappings: [mapping("P1", "acme/app", "REPOSITORY")],
        pullRequests: [pr("pr-1", "acme/app", 1, "2026-06-10", { paths: ["src/x.ts"] })],
        invoices: [],
        decisions: [
          decision("z", "P1", "2026-06", "DISMISS", "2026-06-11", { reason: "z" }),
          decision("a", "P1", "2026-06", "DRAFT_BILLING", "2026-06-11"),
        ],
      },
      AS_OF,
    );
    expect(tied.findings[0].decision?.id).toBe("a");
  });

  it("returns no finding for a project with no merged activity or for empty inputs", () => {
    expect(
      calculateUnbilledWork({ projects: [], mappings: [], pullRequests: [], invoices: [], decisions: [] }, AS_OF),
    ).toEqual({
      window: { fromMonth: "2025-07", toMonth: "2026-06" },
      findings: [],
      skipped: { outsideWindow: 0, unmapped: 0, nonBillable: 0 },
    });
  });
});

describe("unbilledWindow and draft label", () => {
  it("shifts across a year boundary and refuses an invalid month count", () => {
    expect(unbilledWindow(d("2026-01-15"))).toEqual({ fromMonth: "2025-02", toMonth: "2026-01" });
    expect(unbilledWindow(d("2026-06-30"), 1)).toEqual({ fromMonth: "2026-06", toMonth: "2026-06" });
    expect(() => unbilledWindow(d("2026-06-30"), 0)).toThrow(RangeError);
  });

  it("derives a French draft label from the project and the month", () => {
    expect(unbilledDraftLabel("Refonte", "2026-06")).toBe("Prestation — Refonte — juin 2026");
  });
});

describe("unbilledDecisionInputSchema", () => {
  const base = { projectId: "P1", periodMonth: "2026-06" };

  it("accepts a link with invoice, a dismissal with a reason and a draft", () => {
    expect(
      unbilledDecisionInputSchema.safeParse({ ...base, action: "LINK_INVOICE", invoiceId: "inv-1" }).success,
    ).toBe(true);
    expect(
      unbilledDecisionInputSchema.safeParse({ ...base, action: "DISMISS", reason: "Solde déjà facturé" }).success,
    ).toBe(true);
    expect(unbilledDecisionInputSchema.safeParse({ ...base, action: "DRAFT_BILLING" }).success).toBe(true);
  });

  it("requires a reason to dismiss, an invoice to link and a valid month", () => {
    expect(unbilledDecisionInputSchema.safeParse({ ...base, action: "DISMISS", reason: "  " }).success).toBe(false);
    expect(unbilledDecisionInputSchema.safeParse({ ...base, action: "LINK_INVOICE" }).success).toBe(false);
    expect(
      unbilledDecisionInputSchema.safeParse({
        ...base,
        periodMonth: "2026-13",
        action: "DRAFT_BILLING",
      }).success,
    ).toBe(false);
    expect(
      unbilledDecisionInputSchema.safeParse({ ...base, action: "UNKNOWN" }).success,
    ).toBe(false);
  });
});
