import Decimal from "decimal.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { UnbilledWorkView } from "@/modules/micro-business/unbilled.service";

/**
 * The unbilled-work page shows findings with their evidence and the actions for a
 * manager; a member reads them without forms. The service and the action forms are
 * mocked so each state renders exactly.
 */
const requireUserMock = vi.fn();
const getUnbilledWorkMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({ requireUser: () => requireUserMock() }));
vi.mock("@/lib/db", () => ({
  getPrisma: () => {
    throw new Error("a page must not read the database directly");
  },
}));
vi.mock("@/modules/micro-business/unbilled.service", () => ({
  getUnbilledWork: (...args: unknown[]) => getUnbilledWorkMock(...args),
}));
vi.mock("./finding-actions", () => ({
  FindingActions: (props: { projectId: string; periodMonth: string }) =>
    createElement("span", { "data-actions": `${props.projectId}:${props.periodMonth}` }),
}));

const { default: UnbilledPage } = await import("./page");
const { UnbilledInputTooLargeError } = await import("@/modules/micro-business/unbilled.repository");

function session(role = "OWNER") {
  return {
    id: "owner-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-owner",
      name: "Entreprise",
      kind: "COMPANY",
      role,
      modules: ["micro-business"],
    },
  };
}

const VIEW: UnbilledWorkView = {
  asOf: parseDateOnly("2026-06-30"),
  window: { fromMonth: "2025-07", toMonth: "2026-06" },
  findings: [
    {
      projectId: "P1",
      projectName: "Refonte",
      monthKey: "2026-06",
      evidence: [
        {
          pullRequestId: "pr-1",
          repository: "Acme/App",
          number: 12,
          title: "Corrige la facturation",
          url: "https://example.test/Acme/App/pull/12",
          mergedOn: parseDateOnly("2026-06-10"),
          rule: { selector: "REPOSITORY", value: "" },
        },
      ],
      decision: null,
      draftLabel: "Prestation — Refonte — juin 2026",
    },
    {
      projectId: "P2",
      projectName: "Audit",
      monthKey: "2026-05",
      evidence: [
        {
          pullRequestId: "pr-2",
          repository: "Acme/App",
          number: 13,
          title: "Rapport",
          url: "https://example.test/Acme/App/pull/13",
          mergedOn: parseDateOnly("2026-05-20"),
          rule: { selector: "PATH_PREFIX", value: "billing" },
        },
      ],
      decision: {
        id: "d-2",
        projectId: "P2",
        periodMonth: "2026-05",
        action: "DISMISS",
        invoiceId: null,
        reason: "Déjà réglé sur le devis",
        createdBy: "owner-1",
        createdAt: new Date("2026-06-01T10:00:00.000Z"),
      },
      draftLabel: "Prestation — Audit — mai 2026",
    },
    {
      projectId: "P3",
      projectName: "Site",
      monthKey: "2026-04",
      evidence: [
        {
          pullRequestId: "pr-3",
          repository: "Acme/Web",
          number: 14,
          title: "Refonte",
          url: "https://example.test/Acme/Web/pull/14",
          mergedOn: parseDateOnly("2026-04-12"),
          rule: { selector: "BRANCH", value: "main" },
        },
      ],
      decision: {
        id: "d-3",
        projectId: "P3",
        periodMonth: "2026-04",
        action: "DRAFT_BILLING",
        invoiceId: null,
        reason: null,
        createdBy: "owner-1",
        createdAt: new Date("2026-06-02T10:00:00.000Z"),
      },
      draftLabel: "Prestation — Site — avril 2026",
    },
  ],
  decisions: [
    {
      id: "d-3",
      projectId: "P3",
      periodMonth: "2026-04",
      action: "DRAFT_BILLING",
      invoiceId: null,
      reason: null,
      createdBy: "owner-1",
      createdAt: new Date("2026-06-02T10:00:00.000Z"),
      projectName: "Site",
      invoice: null,
    },
    {
      id: "d-2",
      projectId: "P2",
      periodMonth: "2026-05",
      action: "DISMISS",
      invoiceId: null,
      reason: "Déjà réglé sur le devis",
      createdBy: "owner-1",
      createdAt: new Date("2026-06-01T10:00:00.000Z"),
      projectName: "Audit",
      invoice: null,
    },
    {
      id: "d-1",
      projectId: "P1",
      periodMonth: "2026-03",
      action: "LINK_INVOICE",
      invoiceId: "inv-1",
      reason: null,
      createdBy: "owner-1",
      createdAt: new Date("2026-05-01T10:00:00.000Z"),
      projectName: "Refonte",
      invoice: {
        id: "inv-1",
        issuedOn: parseDateOnly("2026-03-20"),
        amount: new Decimal("450.00"),
        currency: "EUR",
      },
    },
  ],
  skipped: { outsideWindow: 0, unmapped: 1, nonBillable: 0 },
  truncated: false,
  projectInvoices: [
    {
      projectId: "P1",
      invoices: [
        {
          id: "inv-1",
          issuedOn: parseDateOnly("2026-03-20"),
          amount: new Decimal("450.00"),
          currency: "EUR",
        },
      ],
    },
  ],
};

async function render(): Promise<string> {
  return renderToStaticMarkup((await UnbilledPage()) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  requireUserMock.mockResolvedValue(session());
  getUnbilledWorkMock.mockResolvedValue(VIEW);
});

describe("unbilled page", () => {
  it("renders the evidence and an action area for a manager, with careful wording", async () => {
    const html = await render();

    // Evidence: PR link, title, merge day and mapping rule.
    expect(html).toContain("Acme/App#12");
    expect(html).toContain("https://example.test/Acme/App/pull/12");
    expect(html).toContain("Corrige la facturation");
    expect(html).toContain("10/06/2026");
    expect(html).toContain("Dépôt entier");
    expect(html).toContain("Dossier « billing »");
    // The action forms are rendered for the open finding.
    expect(html).toContain('data-actions="P1:2026-06"');
    // No false certainty: the wording says no invoice was found on the data read.
    expect(html).toContain("été trouvée");
    expect(html).toContain("pas une certitude comptable");
    expect(html).toContain("rien n&#x27;est facturé automatiquement");
    expect(html).not.toContain("travail non facturé");
    // Skipped activity is stated.
    expect(html).toContain("1 non attribuée(s) ou ambiguë(s)");
  });

  it("shows the latest decision on handled findings and the full history", async () => {
    const html = await render();

    expect(html).toContain("Traitées");
    expect(html).toContain("Écartée");
    expect(html).toContain("Déjà réglé sur le devis");
    expect(html).toContain("Brouillon d&#x27;action de facturation");
    expect(html).toContain("Prestation — Site — avril 2026");
    expect(html).toContain("Historique des décisions");
    expect(html).toContain("Facture rattachée");
    expect(html).toContain("450,00");
  });

  it("gives a member the evidence without action forms", async () => {
    requireUserMock.mockResolvedValue(session("MEMBER"));

    const html = await render();

    expect(html).toContain("Acme/App#12");
    expect(html).not.toContain("data-actions=");
    expect(html).toContain("Seuls le propriétaire et les administrateurs");
  });

  it("shows the empty state when every merged month is covered", async () => {
    getUnbilledWorkMock.mockResolvedValue({
      ...VIEW,
      findings: [],
      decisions: [],
      skipped: { outsideWindow: 0, unmapped: 0, nonBillable: 0 },
    });

    const html = await render();

    expect(html).toContain("Aucune activité fusionnée sans facture rapprochée");
    expect(html).toContain("Aucune décision enregistrée");
  });

  it("masks the detection honestly when the decision history exceeds its bound", async () => {
    getUnbilledWorkMock.mockRejectedValue(new UnbilledInputTooLargeError());

    const html = await render();

    expect(html).toContain("masquée plutôt que partielle");
    expect(html).not.toContain("Acme/App#12");
  });
});
