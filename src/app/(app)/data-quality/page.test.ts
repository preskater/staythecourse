import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_QUALITY_CATEGORIES, type DataQualitySection } from "@/modules/data-quality/domain";

const requireUserMock = vi.fn();
const reportMock = vi.fn();

vi.mock("@/lib/auth/guard", () => ({ requireUser: () => requireUserMock() }));
vi.mock("@/modules/data-quality/repository", () => ({
  readDataQualityReport: (...args: unknown[]) => reportMock(...args),
}));

const { default: DataQualityPage } = await import("./page");

function section(
  category: DataQualitySection["category"],
  overrides: Partial<DataQualitySection> = {},
): DataQualitySection {
  return {
    category,
    state: "ok",
    findings: [],
    truncated: false,
    note: null,
    ...overrides,
  };
}

function report(sections: DataQualitySection[]) {
  return {
    generatedAt: new Date("2026-12-15T12:00:00.000Z"),
    sections,
    totalFindings: sections.reduce((sum, item) => sum + item.findings.length, 0),
  };
}

async function render(sections: DataQualitySection[]): Promise<string> {
  reportMock.mockResolvedValue(report(sections));
  const element = await DataQualityPage();
  return renderToStaticMarkup(element as never);
}

beforeEach(() => {
  requireUserMock.mockReset().mockResolvedValue({
    id: "user-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-1",
      name: "Personnel",
      kind: "PERSONAL",
      role: "ADMIN",
      permissionOverrides: [],
      modules: ["budget", "development", "ai-costs"],
    },
  });
  reportMock.mockReset();
});

describe("data-quality page", () => {
  it("renders findings with severity, safe detail and resolution links", async () => {
    const html = await render([
      section("stale_sources", {
        findings: [
          {
            id: "stale:integration:one",
            category: "stale_sources",
            severity: "error",
            title: "Connexion d'intégration en erreur",
            detail: "GITHUB (github.com) · code HTTP_401",
            href: "/integrations",
            hrefLabel: "Ouvrir les intégrations",
          },
        ],
      }),
      ...DATA_QUALITY_CATEGORIES.filter((category) => category !== "stale_sources").map((category) =>
        section(category),
      ),
    ]);

    expect(html).toContain("Connexion d&#x27;intégration en erreur");
    expect(html).toContain("HTTP_401");
    expect(html).toContain('href="/integrations"');
    expect(html).toContain("Ouvrir les intégrations");
    expect(html).toContain("Rien détecté");
  });

  it("distinguishes forbidden, inactive, failed and truncated states honestly", async () => {
    const html = await render([
      section("stale_sources", {
        state: "forbidden",
        note: "Permission insuffisante pour lire cette famille de données.",
      }),
      section("missing_dimensions", {
        state: "inactive",
        note: "Module requis inactif : détection non exécutée.",
      }),
      section("duplicate_candidates", {
        state: "error",
        note: "Lecture impossible pour le moment : ce n'est pas une absence de problème.",
      }),
      section("invoice_variance", {
        truncated: true,
        note: "Seuls les 200 derniers imports sont relus.",
        findings: [
          {
            id: "variance:one",
            category: "invoice_variance",
            severity: "warning",
            title: "Écart de facture",
            detail: "Novembre 2026 · OPENAI · facture F-1",
            href: "/ai-costs/reconciliation?month=2026-11",
            hrefLabel: "Ouvrir le rapprochement",
          },
        ],
      }),
      section("incomplete_periods", { state: "ok", findings: [] }),
    ]);

    expect(html).toContain("Non accessible");
    expect(html).toContain("Module inactif");
    expect(html).toContain("ce n&#x27;est pas une absence de problème");
    expect(html).toContain("Liste tronquée");
    expect(html).toContain("Seuls les 200 derniers imports sont relus.");
    expect(html).toContain("Écart de facture");
    expect(html).toContain("Aucune période incomplète détectée.");
  });

  it("shows a summary with counts and non-legacy states", async () => {
    const html = await render([
      section("stale_sources", {
        findings: [
          {
            id: "a",
            category: "stale_sources",
            severity: "warning",
            title: "Source de dépôt périmée",
            detail: "GITLAB",
            href: "/integrations",
            hrefLabel: "Ouvrir les intégrations",
          },
        ],
      }),
      section("missing_dimensions", { state: "forbidden" }),
      section("duplicate_candidates", { state: "inactive" }),
      section("invoice_variance", { state: "error" }),
      section("incomplete_periods"),
    ]);

    expect(html).toContain("Sources périmées : 1");
    expect(html).toContain("Dimensions manquantes : non accessible");
    expect(html).toContain("Doublons candidats : module inactif");
    expect(html).toContain("Écarts de facture : erreur de lecture");
    expect(html).toContain("Périodes incomplètes : 0");
  });
});
