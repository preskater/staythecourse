import Decimal from "decimal.js";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import type { AgentCostCoverageResult } from "@/modules/agents/coverage.service";

/**
 * The agents page renders the cost coverage section only for a role holding
 * `read-internal-rates`; the wording audit checks that coverage is presented as a
 * ratio and never as causal revenue or a return on investment.
 */
const requireUserMock = vi.fn();
const readAgentPerformanceMock = vi.fn();
const getAgentCostCoverageMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({ requireUser: () => requireUserMock() }));
vi.mock("@/modules/agents/metrics.repository", () => ({
  readAgentPerformance: () => readAgentPerformanceMock(),
}));
vi.mock("@/modules/agents/coverage.service", () => ({
  getAgentCostCoverage: (...args: unknown[]) => getAgentCostCoverageMock(...args),
}));

const { default: AgentsPage } = await import("./page");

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
      modules: ["agents"],
    },
  };
}

const COVERAGE: AgentCostCoverageResult = {
  revenueState: "ok",
  report: {
    asOf: parseDateOnly("2026-06-30"),
    truncated: false,
    revenueAvailable: true,
    runs: 6,
    runsWithCost: 3,
    acceptedRuns: 6,
    mergedPullRequests: 5,
    coverage: [
      {
        currency: "EUR",
        revenue: new Decimal("1500.00"),
        agentCost: new Decimal("600.00"),
        sample: 5,
        state: "ok",
        coverage: new Decimal("2.5"),
        projects: [
          {
            projectId: "P1",
            projectName: "Alpha",
            currency: "EUR",
            revenue: new Decimal("900.00"),
            agentCost: new Decimal("310.00"),
            coverage: new Decimal("2.9032"),
          },
        ],
      },
    ],
    spend: [{ currency: "EUR", attributedCost: new Decimal("600.00"), unattributedCost: new Decimal("130.00") }],
    costPerAcceptedTask: [
      { currency: "EUR", totalCost: new Decimal("490.00"), sample: 6, state: "ok", value: new Decimal("81.67") },
    ],
    costPerMergedChange: [
      { currency: "EUR", totalCost: new Decimal("490.00"), sample: 5, state: "ok", value: new Decimal("98.00") },
    ],
    rework: {
      signals: 2,
      mergedPullRequests: 5,
      sample: 5,
      state: "ok",
      ratio: new Decimal("0.4"),
    },
  },
};

async function render(): Promise<string> {
  return renderToStaticMarkup((await AgentsPage()) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  requireUserMock.mockResolvedValue(session());
  readAgentPerformanceMock.mockResolvedValue({ runs: [], links: [], truncated: false });
  getAgentCostCoverageMock.mockResolvedValue(COVERAGE);
});

describe("agents page — cost coverage", () => {
  it("renders the formulas next to the metrics and keeps the wording non-causal", async () => {
    const html = await render();

    expect(html).toContain("Couverture des coûts d&#x27;agents");
    expect(html).toContain("Couverture = revenu reconnu");
    expect(html).toContain("Coût par tâche acceptée =");
    expect(html).toContain("Coût par changement fusionné =");
    expect(html).toContain("Taux de reprise =");
    expect(html).toContain("2,5 ×");
    expect(html).toContain("81,67");
    expect(html).toContain("98,00");

    // The wording audit: coverage is a ratio, never a causal claim or a return claim.
    expect(html).toContain("jamais une causalité");
    expect(html).toContain("jamais un retour sur investissement");
    for (const forbidden of [
      "a généré",
      "a rapporté",
      "grâce à",
      "grâce aux",
      "causé par",
      "ROI de",
      "retour sur investissement de",
    ]) {
      expect(html).not.toContain(forbidden);
    }
  });

  it("masks the section for a role without read-internal-rates", async () => {
    requireUserMock.mockResolvedValue(session("MEMBER"));
    getAgentCostCoverageMock.mockResolvedValue(null);

    const html = await render();

    expect(html).toContain("La couverture des coûts d&#x27;agents est masquée");
    expect(html).not.toContain("Couverture = revenu reconnu");
  });

  it("shows sample warnings and the module-inactive state honestly", async () => {
    getAgentCostCoverageMock.mockResolvedValue({
      revenueState: "module-inactive",
      report: {
        ...COVERAGE.report,
        revenueAvailable: false,
        coverage: [],
        costPerAcceptedTask: [
          { currency: "EUR", totalCost: new Decimal("490.00"), sample: 2, state: "insufficient", value: null },
        ],
        rework: { signals: 1, mergedPullRequests: 2, sample: 2, state: "insufficient", ratio: null },
      },
    });

    const html = await render();

    expect(html).toContain("Module Micro-entreprise inactif");
    expect(html).toContain("Échantillon insuffisant");
    expect(html).toContain("seuil de 5");
    // The formulas stay documented, but no coverage table is rendered.
    expect(html).not.toContain("Couverture des coûts d&#x27;agents par devise");
    expect(html).not.toContain("Détail par projet");
  });
});
