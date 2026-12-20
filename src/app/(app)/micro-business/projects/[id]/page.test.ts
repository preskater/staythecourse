import Decimal from "decimal.js";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { ProjectEconomicsView } from "@/modules/profitability/economics.service";

/**
 * The project economics page has two distinct states to keep apart: confidential
 * sections masked for a role without `read-internal-rates`, and the full view for the
 * owner. The service is mocked so each state renders exactly.
 */
const requireUserMock = vi.fn();
const getProjectEconomicsMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({ requireUser: () => requireUserMock() }));
vi.mock("@/lib/db", () => ({
  getPrisma: () => {
    throw new Error("a page must not read the database directly");
  },
}));
vi.mock("@/modules/profitability/economics.service", () => ({
  getProjectEconomics: (...args: unknown[]) => getProjectEconomicsMock(...args),
}));

const { default: ProjectEconomicsPage } = await import("./page");

const AS_OF = parseDateOnly("2026-06-30");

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

const BASE: ProjectEconomicsView = {
  project: {
    id: "P1",
    name: "Refonte",
    billingReference: null,
    clientId: "client-1",
    clientName: "Client fictif",
    billingModel: "FIXED_PRICE",
    status: "ACTIVE",
    currency: "EUR",
    startDate: parseDateOnly("2026-01-01"),
    endDate: parseDateOnly("2026-09-30"),
    notes: null,
    archived: false,
  },
  asOf: AS_OF,
  currencies: ["EUR"],
  revenue: [
    {
      currency: "EUR",
      invoiced: new Decimal("100.00"),
      creditNotes: new Decimal("0.00"),
      netIssued: new Decimal("100.00"),
      recognised: new Decimal("100.00"),
      collected: new Decimal("50.00"),
      writtenOff: new Decimal("0.00"),
      outstanding: new Decimal("50.00"),
    },
  ],
  documents: [],
  revenueError: null,
  importedInvoices: { rows: [], truncated: false },
  confidential: null,
  confidentialError: null,
  delivery: { developmentEnabled: false, mappings: [], repositories: [], time: null },
};

async function render(): Promise<string> {
  const element = await ProjectEconomicsPage({ params: Promise.resolve({ id: "P1" }) });
  return renderToStaticMarkup(element as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  requireUserMock.mockResolvedValue(session());
  getProjectEconomicsMock.mockResolvedValue(BASE);
});

describe("project economics page", () => {
  it("masks confidential fields for a role without read-internal-rates, showing unavailable, not a fake zero", async () => {
    requireUserMock.mockResolvedValue(session("MEMBER"));

    const html = await render();

    expect(html).toContain("Refonte");
    expect(html).toContain("100,00");
    expect(html).toContain("Indisponible");
    expect(html).toContain("permission « taux internes »");
    expect(html).toContain("Aucune facture ni avoir");
    expect(html).toContain("Aucune facture importée rapprochée");
    expect(html).toContain("règles de rentabilité v1");
    expect(html).not.toContain("Coûts directs et frais généraux");
    expect(html).not.toContain("Aucun estimé saisi");
    expect(html).not.toContain("Entrées de coût attribuées au projet");
    expect(html).toContain("Module Développement inactif");
  });

  it("renders costs, forecast, estimate variance and delivery drill-downs for the owner", async () => {
    getProjectEconomicsMock.mockResolvedValue({
      ...BASE,
      confidential: {
        ruleVersion: "v1",
        costs: [
          {
            currency: "EUR",
            directCost: new Decimal("40.00"),
            overhead: new Decimal("10.00"),
            contributionMargin: new Decimal("60.00"),
            result: new Decimal("50.00"),
            directEntries: [
              {
                entryId: "E1",
                periodStart: parseDateOnly("2026-05-10"),
                label: "Serveur",
                source: "Saisie manuelle",
                actuality: "Constaté",
                entryAmount: new Decimal("40.00"),
                share: new Decimal("40.00"),
                wholeEntry: true,
              },
            ],
            overheadEntries: [],
            overheadPool: new Decimal("10.00"),
            overheadUnallocated: new Decimal("0.00"),
            revenueShareBasis: {
              projectRevenue: new Decimal("100.00"),
              eligibleRevenue: new Decimal("100.00"),
            },
          },
        ],
        forecast: [],
        estimateVariance: [
          {
            currency: "EUR",
            retainedTotal: new Decimal("150.00"),
            rows: [
              {
                id: "est-1",
                recordedOn: parseDateOnly("2026-06-20"),
                rationale: "Solde du devis",
                estimatedRemaining: new Decimal("30.00"),
                directCostAtEstimate: new Decimal("100.00"),
                impliedTotal: new Decimal("130.00"),
                variance: new Decimal("20.00"),
                latest: true,
              },
            ],
          },
        ],
        explorerAvailable: true,
        explorerFrom: parseDateOnly("2026-05-10"),
      },
      delivery: {
        developmentEnabled: true,
        mappings: [{ repository: "acme/app", selector: "REPOSITORY", value: "" }],
        repositories: [{ repository: "acme/app", displayName: "Acme/App" }],
        time: {
          totalMinutes: 90,
          count: 1,
          truncated: false,
          rows: [
            {
              id: "te-1",
              spentOn: parseDateOnly("2026-06-20"),
              repository: "Acme/App",
              mergeRequestNumber: 12,
              durationMinutes: 90,
              provider: "GITHUB",
            },
          ],
        },
      },
    });

    const html = await render();

    expect(html).toContain("Coûts directs et frais généraux");
    expect(html).toContain("Serveur");
    expect(html).toContain("Saisie manuelle");
    expect(html).toContain("Constaté");
    expect(html).toContain("Écart d&#x27;estimé");
    expect(html).toContain("Solde du devis");
    expect(html).toContain("+20,00");
    expect(html).toContain("Dépassement");
    expect(html).toContain("Acme/App");
    expect(html).toContain("/integrations?repo=Acme%2FApp");
    expect(html).toContain("1 h 30 min");
    expect(html).toContain("tab=explorer");
    expect(html).not.toContain("Indisponible");
  });

  it("shows the too-large state without partial confidential figures", async () => {
    getProjectEconomicsMock.mockResolvedValue({ ...BASE, confidentialError: "too-large" });

    const html = await render();

    expect(html).toContain("masquées plutôt que partielles");
    expect(html).not.toContain("Coûts directs et frais généraux");
    expect(html).not.toContain("réservée au propriétaire");
  });

  it("hides revenue honestly when its documents exceed the bound", async () => {
    getProjectEconomicsMock.mockResolvedValue({
      ...BASE,
      revenue: [],
      documents: [],
      revenueError: "too-large",
    });

    const html = await render();

    expect(html).toContain("Trop de documents de revenu");
    expect(html).toContain("Indisponible");
    expect(html).not.toContain("Aucune facture ni avoir");
    expect(html).not.toContain("Aucun revenu enregistré");
  });

  it("answers not-found for an unknown or foreign project", async () => {
    getProjectEconomicsMock.mockResolvedValue(null);
    await expect(render()).rejects.toThrow();
  });
});
