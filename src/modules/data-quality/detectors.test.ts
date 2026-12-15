import { describe, expect, it } from "vitest";
import {
  detectDuplicateCandidates,
  detectIncompletePeriods,
  detectInvoiceVariance,
  detectMissingDimensions,
  detectStaleSources,
} from "./detectors";

const NOW = new Date("2026-12-15T12:00:00.000Z");
const FRESH = new Date("2026-12-15T08:00:00.000Z");
const STALE = new Date("2026-12-13T08:00:00.000Z");

describe("detectStaleSources", () => {
  it("flags stale, never-synchronised and error integration sources only", () => {
    const findings = detectStaleSources(
      {
        integrations: [
          {
            id: "fresh",
            provider: "GITHUB",
            instanceUrl: "",
            status: "CONNECTED",
            lastSyncedAt: FRESH,
            lastSyncError: null,
          },
          {
            id: "stale",
            provider: "GITLAB",
            instanceUrl: "https://gitlab.example.test",
            status: "CONNECTED",
            lastSyncedAt: STALE,
            lastSyncError: null,
          },
          {
            id: "never",
            provider: "GITHUB",
            instanceUrl: "",
            status: "NOT_CONNECTED",
            lastSyncedAt: null,
            lastSyncError: null,
          },
          {
            id: "error",
            provider: "GITHUB",
            instanceUrl: "",
            status: "ERROR",
            lastSyncedAt: FRESH,
            lastSyncError: "HTTP_401",
          },
        ],
        bankConnections: [],
        aiConnections: [],
      },
      NOW,
    );

    expect(findings.map((finding) => finding.id)).toEqual([
      "stale:integration:stale",
      "stale:integration:never",
      "stale:integration:error",
    ]);
    expect(findings[0]).toMatchObject({
      severity: "warning",
      href: "/integrations",
      hrefLabel: "Ouvrir les intégrations",
    });
    expect(findings[0].detail).toContain("gitlab.example.test");
    expect(findings[2]).toMatchObject({ severity: "error", detail: expect.stringContaining("HTTP_401") });
  });

  it("flags bank reauthorisation, errors, never-synced and stale connections", () => {
    const findings = detectStaleSources(
      {
        integrations: [],
        bankConnections: [
          { id: "reauth", bankName: "Banque A", status: "REAUTH_REQUIRED", lastSyncedAt: FRESH, lastSyncError: null },
          { id: "error", bankName: "Banque B", status: "ERROR", lastSyncedAt: null, lastSyncError: "BANK_DOWN" },
          { id: "never", bankName: "Banque C", status: "CONNECTED", lastSyncedAt: null, lastSyncError: null },
          { id: "stale", bankName: "Banque D", status: "CONNECTED", lastSyncedAt: STALE, lastSyncError: null },
          { id: "pending", bankName: "Banque E", status: "PENDING", lastSyncedAt: null, lastSyncError: null },
          { id: "off", bankName: "Banque F", status: "DISCONNECTED", lastSyncedAt: null, lastSyncError: null },
          { id: "fresh", bankName: "Banque G", status: "CONNECTED", lastSyncedAt: FRESH, lastSyncError: null },
        ],
        aiConnections: [],
      },
      NOW,
    );

    expect(findings.map((finding) => finding.id)).toEqual([
      "stale:bank:reauth",
      "stale:bank:error",
      "stale:bank:never",
      "stale:bank:stale",
    ]);
    expect(findings.every((finding) => finding.href === "/budget/bank")).toBe(true);
    expect(findings[0].detail).toContain("Banque A");
  });

  it("flags invalid AI connections and ignores revoked ones", () => {
    const findings = detectStaleSources(
      {
        integrations: [],
        bankConnections: [],
        aiConnections: [
          { id: "invalid", provider: "OPENAI", accountLabel: "Organisation A", status: "INVALID", lastValidationError: "UNAUTHORIZED" },
          { id: "revoked", provider: "ANTHROPIC", accountLabel: null, status: "REVOKED", lastValidationError: null },
          { id: "valid", provider: "CURSOR", accountLabel: null, status: "VALID", lastValidationError: null },
        ],
      },
      NOW,
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: "stale:ai:invalid",
      severity: "error",
      href: "/ai-costs/connections",
      detail: expect.stringContaining("UNAUTHORIZED"),
    });
  });
});

describe("detectMissingDimensions", () => {
  it("lists unallocated, partial and dimension-less draft entries only", () => {
    const findings = detectMissingDimensions({
      inboxEntries: [
        { id: "unalloc", periodStart: "2026-11-01", periodEnd: "2026-11-30", amount: "120.00", currency: "EUR", state: "UNALLOCATED", hasDimension: false },
        { id: "partial", periodStart: "2026-11-01", periodEnd: "2026-11-01", amount: "-10.00", currency: "EUR", state: "PARTIAL", hasDimension: true },
        { id: "nodim", periodStart: "2026-11-01", periodEnd: "2026-11-30", amount: "5.00", currency: "USD", state: "ALLOCATED", hasDimension: false },
        { id: "ready", periodStart: "2026-11-01", periodEnd: "2026-11-30", amount: "9.00", currency: "EUR", state: "ALLOCATED", hasDimension: true },
      ],
      mappingItems: [],
    });

    expect(findings.map((finding) => finding.id)).toEqual([
      "missing:entry:unalloc",
      "missing:entry:partial",
      "missing:entry:nodim",
    ]);
    expect(findings[0].title).toBe("Coût non réparti");
    expect(findings[0].detail).toContain("120.00 EUR");
    expect(findings[0].href).toBe("/ai-costs/inbox");
    expect(findings[2].detail).toContain("aucune dimension");
  });

  it("lists unmapped and ambiguous mapping items without provider titles", () => {
    const findings = detectMissingDimensions({
      inboxEntries: [],
      mappingItems: [
        { kind: "ISSUE", repository: "acme/api", number: 12, status: "unmapped", selectorLabel: null, candidateProjectNames: [] },
        { kind: "PULL_REQUEST", repository: "acme/web", number: 4, status: "ambiguous", selectorLabel: "Étiquette", candidateProjectNames: ["Facturation", "Interne"] },
      ],
    });

    expect(findings.map((finding) => finding.id)).toEqual([
      "missing:mapping:acme/api:ISSUE:12",
      "missing:mapping:acme/web:PULL_REQUEST:4",
    ]);
    expect(findings[0].title).toBe("Activité non attribuée");
    expect(findings[1].title).toBe("Attribution ambiguë");
    expect(findings[1].detail).toContain("Facturation, Interne");
    expect(findings[1].href).toBe("/micro-business/mapping");
  });
});

describe("detectDuplicateCandidates", () => {
  const base = {
    accountId: "acc-1",
    accountName: "Compte courant",
    operationDate: new Date("2026-11-05T00:00:00.000Z"),
    label: "Courses",
    amount: "12.50",
    currency: "EUR",
  };

  it("groups same account, date, normalised label and amount, without exposing the label", () => {
    const findings = detectDuplicateCandidates([
      { ...base, id: "tx-1", label: "Courses  " },
      { ...base, id: "tx-2", label: " Courses", amount: "12.5" },
      { ...base, id: "tx-3", accountId: "acc-2", accountName: "Autre compte" },
      { ...base, id: "tx-4", operationDate: new Date("2026-11-06T00:00:00.000Z") },
      { ...base, id: "tx-5", amount: "13.00" },
    ]);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      category: "duplicate_candidates",
      severity: "warning",
      title: "Doublons candidats",
      href: "/budget?tab=operations&month=2026-11&account=acc-1",
    });
    expect(findings[0].detail).toContain("2 opérations");
    expect(findings[0].detail).toContain("12.50 EUR");
    expect(findings[0].detail).not.toContain("Courses");
    expect(JSON.stringify(findings)).not.toContain("Courses");
  });

  it("produces no finding when every transaction is unique", () => {
    expect(detectDuplicateCandidates([{ ...base, id: "tx-1" }])).toEqual([]);
  });
});

describe("detectInvoiceVariance", () => {
  it("flags invoices by status and periods missing an invoice or usage", () => {
    const findings = detectInvoiceVariance([
      {
        monthKey: "2026-11",
        invoices: [
          { id: "inv-ok", provider: "OPENAI", number: "F-1", status: "RECONCILED", usageVariance: "0.00", currency: "EUR" },
          { id: "inv-var", provider: "OPENAI", number: "F-2", status: "VARIANCE", usageVariance: "12.34", currency: "EUR" },
          { id: "inv-usage", provider: "ANTHROPIC", number: "F-3", status: "MISSING_USAGE", usageVariance: null, currency: "EUR" },
          { id: "inv-rate", provider: "CURSOR", number: "F-4", status: "MISSING_RATE", usageVariance: null, currency: "EUR" },
        ],
        providers: [
          {
            provider: "OPENROUTER",
            state: "MISSING_INVOICE",
            reportedAmounts: [{ currency: "USD", amount: "20.00" }],
            estimatedAmounts: [],
            invoiceCount: 0,
          },
          {
            provider: "ANTHROPIC",
            state: "MISSING_USAGE",
            reportedAmounts: [],
            estimatedAmounts: [],
            invoiceCount: 1,
          },
          {
            provider: "GITHUB_COPILOT",
            state: "MISSING_USAGE",
            reportedAmounts: [],
            estimatedAmounts: [],
            invoiceCount: 0,
          },
        ],
      },
    ]);

    expect(findings.map((finding) => finding.id)).toEqual([
      "variance:invoice:2026-11:inv-var",
      "variance:invoice:2026-11:inv-usage",
      "variance:invoice:2026-11:inv-rate",
      "variance:period:2026-11:OPENROUTER",
      "variance:period:2026-11:GITHUB_COPILOT",
    ]);
    expect(findings[0]).toMatchObject({
      severity: "error",
      href: "/ai-costs/reconciliation?month=2026-11",
      detail: expect.stringContaining("12.34 EUR"),
    });
    expect(findings[3].title).toBe("Facture manquante");
    expect(findings[3].detail).toContain("20.00 USD");
    expect(findings[4].title).toBe("Usage manquant");
  });
});

describe("detectIncompletePeriods", () => {
  it("flags partial, failed and abandoned sync runs only", () => {
    const findings = detectIncompletePeriods(
      {
        syncRuns: [
          { id: "ok", connectionId: "c1", provider: "GITHUB", instanceUrl: "", status: "SUCCESS", startedAt: STALE, failed: 0, errorSummary: null },
          { id: "partial", connectionId: "c1", provider: "GITHUB", instanceUrl: "", status: "PARTIAL", startedAt: FRESH, failed: 2, errorSummary: null },
          { id: "failed", connectionId: "c2", provider: "GITLAB", instanceUrl: "https://gitlab.example.test", status: "FAILED", startedAt: FRESH, failed: 1, errorSummary: "HTTP_500" },
          { id: "abandoned", connectionId: "c3", provider: "GITHUB", instanceUrl: "", status: "RUNNING", startedAt: STALE, failed: 0, errorSummary: null },
          { id: "running", connectionId: "c4", provider: "GITHUB", instanceUrl: "", status: "RUNNING", startedAt: new Date("2026-12-15T11:30:00.000Z"), failed: 0, errorSummary: null },
        ],
        bankConnections: [],
        aiImports: [],
      },
      NOW,
    );

    expect(findings.map((finding) => finding.id)).toEqual([
      "incomplete:sync:partial",
      "incomplete:sync:failed",
      "incomplete:sync:abandoned",
    ]);
    expect(findings[0]).toMatchObject({ severity: "warning", detail: expect.stringContaining("2 dépôt") });
    expect(findings[1]).toMatchObject({ severity: "error", detail: expect.stringContaining("HTTP_500") });
    expect(findings[2]).toMatchObject({ severity: "error", href: "/integrations" });
  });

  it("flags connected bank connections with errors, failed rows or a truncated duplicate scan", () => {
    const base = { status: "CONNECTED", lastSyncError: null, lastRunFailed: 0, duplicateScanTruncated: false };
    const findings = detectIncompletePeriods(
      {
        syncRuns: [],
        bankConnections: [
          { ...base, id: "error", bankName: "Banque A", lastSyncError: "TRANSACTIONS_TRUNCATED" },
          { ...base, id: "truncated", bankName: "Banque B", duplicateScanTruncated: true },
          { ...base, id: "failed", bankName: "Banque C", lastRunFailed: 2 },
          { ...base, id: "ok", bankName: "Banque D" },
          { ...base, id: "reauth", bankName: "Banque E", status: "REAUTH_REQUIRED" },
        ],
        aiImports: [],
      },
      NOW,
    );

    expect(findings.map((finding) => finding.id)).toEqual([
      "incomplete:bank:error",
      "incomplete:bank:truncated",
      "incomplete:bank:failed",
    ]);
    expect(findings[0]).toMatchObject({ severity: "error", href: "/budget/bank" });
    expect(findings[1].detail).toContain("tronquée");
    expect(findings[2].detail).toContain("2 ligne(s)");
  });

  it("flags incomplete AI cost and usage imports from audit metadata", () => {
    const base = {
      failed: false,
      error: null,
      reconciliation: null,
      stoppedBy: "none",
      usageStoppedBy: "none",
      seats: null,
    };
    const findings = detectIncompletePeriods(
      {
        syncRuns: [],
        bankConnections: [],
        aiImports: [
          { ...base, id: "mismatch", provider: "OPENAI", kind: "ai_costs", reconciliation: "MISMATCH" },
          { ...base, id: "incomplete", provider: "ANTHROPIC", kind: "ai_costs", reconciliation: "INCOMPLETE" },
          { ...base, id: "stopped", provider: "CURSOR", kind: "ai_costs", reconciliation: "RECONCILED", stoppedBy: "MAX_PAGES" },
          { ...base, id: "clean", provider: "OPENROUTER", kind: "ai_costs", reconciliation: "RECONCILED" },
          { ...base, id: "seats", provider: "GITHUB_COPILOT", kind: "ai_usage", seats: "INCOMPLETE" },
          { ...base, id: "usage-clean", provider: "GITHUB_COPILOT", kind: "ai_usage", seats: "COMPLETE" },
        ],
      },
      NOW,
    );

    expect(findings.map((finding) => finding.id)).toEqual([
      "incomplete:ai:mismatch",
      "incomplete:ai:incomplete",
      "incomplete:ai:stopped",
      "incomplete:ai:seats",
    ]);
    expect(findings[0].severity).toBe("error");
    expect(findings[1].severity).toBe("warning");
    expect(findings[2].title).toContain("arrêté");
    expect(findings[3].title).toBe("Import d'usage IA incomplet");
    expect(findings.every((finding) => finding.href === "/ai-costs/import")).toBe(true);
  });

  it("flags failed AI cost and usage imports instead of skipping them", () => {
    const base = {
      failed: true,
      error: "UNAUTHORIZED",
      reconciliation: null,
      stoppedBy: null,
      usageStoppedBy: null,
      seats: null,
    };
    const findings = detectIncompletePeriods(
      {
        syncRuns: [],
        bankConnections: [],
        aiImports: [
          { ...base, id: "costs-failed", provider: "OPENAI", kind: "ai_costs" },
          { ...base, id: "usage-failed", provider: "GITHUB_COPILOT", kind: "ai_usage", error: null },
        ],
      },
      NOW,
    );

    expect(findings.map((finding) => finding.id)).toEqual([
      "incomplete:ai:costs-failed",
      "incomplete:ai:usage-failed",
    ]);
    expect(findings[0]).toMatchObject({
      severity: "error",
      title: "Import de coûts fournisseur en échec",
      detail: expect.stringContaining("UNAUTHORIZED"),
    });
    expect(findings[1]).toMatchObject({
      severity: "error",
      title: "Import d'usage IA en échec",
    });
  });
});
