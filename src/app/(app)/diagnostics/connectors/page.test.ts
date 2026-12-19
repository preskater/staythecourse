import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConnectorDiagnostic,
  ConnectorFamilyDiagnostic,
} from "@/modules/diagnostics/connectors";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  readConnectorDiagnostics: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireUser: mocks.requireUser }));
vi.mock("@/modules/diagnostics/connector-run", () => ({
  readConnectorDiagnostics: mocks.readConnectorDiagnostics,
}));
vi.mock("./actions", () => ({ retryConnectorAction: vi.fn() }));

const { default: ConnectorDiagnosticsPage, dynamic } = await import("./page");

const NOW = new Date("2026-12-19T12:00:00.000Z");

const integrationConnector: ConnectorDiagnostic = {
  id: "conn-1",
  connectorType: "INTEGRATION",
  name: "GitHub",
  detail: "github.com",
  state: "FAILED",
  stateLabel: "Échec",
  stateTone: "negative",
  permissions: "Non communiquées par le fournisseur · lecture seule requise : repo:read.",
  quota: "Aucun quota lu pour cette connexion.",
  rateLimit: "Aucune limite signalée.",
  position: "Aucune ressource en cache conditionnel : chaque passage relit depuis le début.",
  freshness: "Dernière réussite : 18/12/2026 10:00.",
  error: "Jeton ou clé refusé par le fournisseur (expiré, invalide ou révoqué).",
  retryable: true,
  retryLabel: "Relancer la synchronisation",
  reconnectHref: "/integrations",
  reconnectLabel: "Reconnecter le jeton",
};

const integrationFamily: ConnectorFamilyDiagnostic = {
  family: "INTEGRATION",
  title: "Dépôts GitHub et GitLab",
  description: "Connexions de développement en lecture seule : jetons chiffrés, synchronisation bornée.",
  setupHref: "/integrations",
  setupLabel: "Gérer les intégrations",
  notice: null,
  emptyTitle: "Aucune connexion GitHub ou GitLab",
  emptyDescription: "Connectez GitHub ou GitLab depuis la page Intégrations.",
  connectors: [integrationConnector],
};

const aiConnector: ConnectorDiagnostic = {
  ...integrationConnector,
  id: "ai-1",
  connectorType: "AI_PROVIDER",
  name: "Anthropic",
  detail: "Organisation fictive",
  permissions: "Non communiquées par le fournisseur · lecture seule requise : admin:read.",
  retryLabel: "Revérifier la clé",
  reconnectHref: "/ai-costs/connections",
  reconnectLabel: "Remplacer la clé",
};

const aiFamily: ConnectorFamilyDiagnostic = {
  ...integrationFamily,
  family: "AI_PROVIDER",
  title: "Fournisseurs IA",
  description: "Clés de lecture de l'usage et des coûts.",
  setupHref: "/ai-costs/connections",
  setupLabel: "Gérer les clés",
  emptyTitle: "Aucune clé de fournisseur IA",
  emptyDescription: "Ajoutez une clé depuis la page des clés des fournisseurs IA.",
  connectors: [aiConnector],
};

function session(role = "OWNER", kind = "PERSONAL") {
  return {
    id: "owner-1",
    email: "owner@example.test",
    name: null,
    sessionId: "session-1",
    workspace: {
      id: "ws-1",
      name: "Personnel",
      kind,
      role,
      modules: ["development", "ai-costs", "budget"],
    },
  };
}

async function render(
  params: Record<string, string> = {},
  report: { families: ConnectorFamilyDiagnostic[]; generatedAt: string } = {
    families: [integrationFamily],
    generatedAt: NOW.toISOString(),
  },
  user = session(),
): Promise<string> {
  mocks.requireUser.mockResolvedValue(user);
  mocks.readConnectorDiagnostics.mockResolvedValue(report);
  const element = await ConnectorDiagnosticsPage({ searchParams: Promise.resolve(params) });
  return renderToStaticMarkup(element as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("connector diagnostics page", () => {
  it("is never served from a static cache", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("requires a session before reading any connector", async () => {
    mocks.requireUser.mockRejectedValue(new Error("/login"));

    await expect(
      ConnectorDiagnosticsPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("/login");
    expect(mocks.readConnectorDiagnostics).not.toHaveBeenCalled();
  });

  it("reads the diagnostics for the session workspace only and renders the connector details", async () => {
    const html = await render();

    expect(mocks.readConnectorDiagnostics).toHaveBeenCalledWith(session().workspace);
    expect(html).toContain("Dépôts GitHub et GitLab");
    expect(html).toContain("GitHub");
    expect(html).toContain("Échec");
    expect(html).toContain("Jeton ou clé refusé par le fournisseur");
    expect(html).toContain("repo:read");
    expect(html).toContain('href="/integrations"');
    expect(html).toContain("Relancer la synchronisation");
    expect(html).toContain('name="connectorType" value="INTEGRATION"');
    expect(html).toContain('name="connectionId" value="conn-1"');
    // Both tabs are reachable.
    expect(html).toContain('href="/diagnostics"');
    expect(html).toContain('href="/diagnostics/connectors"');
  });

  it("hides the retry button when the connector is not retryable", async () => {
    const html = await render({}, {
      families: [
        {
          ...integrationFamily,
          connectors: [{ ...integrationConnector, retryable: false }],
        },
      ],
      generatedAt: NOW.toISOString(),
    });

    expect(html).not.toContain("Relancer la synchronisation");
    expect(html).toContain("Reconnecter le jeton");
  });

  it("hides the AI retry button for a member without the manager role", async () => {
    const html = await render(
      {},
      { families: [aiFamily], generatedAt: NOW.toISOString() },
      session("MEMBER"),
    );

    expect(html).not.toContain("Revérifier la clé");
    expect(html).toContain('href="/ai-costs/connections"');
  });

  it("shows the empty state for an active family without connections and for no active module", async () => {
    const emptyFamily = await render({}, {
      families: [{ ...integrationFamily, connectors: [] }],
      generatedAt: NOW.toISOString(),
    });
    expect(emptyFamily).toContain("Aucune connexion GitHub ou GitLab");

    const noFamily = await render({}, { families: [], generatedAt: NOW.toISOString() });
    expect(noFamily).toContain("Aucun module connecteur actif");
  });

  it("reports retry outcomes with fixed French messages", async () => {
    expect(await render({ status: "retry-ok" })).toContain("Relance terminée");
    expect(await render({ status: "retry-failed" })).toContain("Relance terminée en échec");
    expect(await render({ status: "retry-skipped", code: "DAILY_LIMIT" })).toContain(
      "quatre actualisations bancaires",
    );
    expect(await render({ status: "retry-skipped", code: "SOME_NEW_CODE" })).toContain(
      "Relance ignorée",
    );
    expect(await render({ status: "retry-skipped", code: "SOME_NEW_CODE" })).not.toContain(
      "SOME_NEW_CODE",
    );
    expect(await render({ status: "forbidden" })).toContain("rôles autorisés");
    expect(await render({ status: "invalid" })).toContain("Demande de relance invalide");
  });
});
