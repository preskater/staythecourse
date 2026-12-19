import { ONBOARDING_STEPS } from "@/modules/onboarding/domain";
import type { ModuleKey } from "@/modules/catalog/catalog";
import { DEMO_MODULE_KEYS, DEMO_WORKSPACE_ID, DEMO_WORKSPACE_NAME } from "./domain";

/**
 * Fictitious demonstration dataset (M19-02).
 *
 * Pure and deterministic: fixed identifiers and amounts, dates derived from the
 * anchor day (the day the reset runs) so the current cycle always has data, and
 * every metadata timestamp pinned to the anchor instant so resetting twice on the
 * same day reproduces the same rows.
 *
 * Four profitability scenarios live side by side, in EUR only:
 * - profitable: settled invoice well above direct costs;
 * - at-risk: overdue unpaid invoice, direct costs above revenue;
 * - incomplete: issued invoice, only a DRAFT ESTIMATED cost entry spanning into
 *   the next month (no finalized costs);
 * - unallocated: draft cost entries awaiting an allocation, one partial.
 *
 * Nothing here is real data, a credential or a provider call.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export const DEMO_SCENARIOS = ["PROFITABLE", "AT_RISK", "INCOMPLETE", "UNALLOCATED"] as const;
export type DemoScenario = (typeof DEMO_SCENARIOS)[number];

export const DEMO_IDS = {
  clients: {
    atelier: "demo-client-atelier",
    nord: "demo-client-nord",
  },
  projects: {
    profitable: "demo-project-profitable",
    atRisk: "demo-project-at-risk",
    incomplete: "demo-project-incomplete",
  },
  documents: {
    profitable: "demo-invoice-profitable",
    atRisk: "demo-invoice-at-risk",
    incomplete: "demo-invoice-incomplete",
  },
  payments: {
    profitable: "demo-payment-profitable",
  },
  costs: {
    profitableAi: "demo-cost-profitable-ai",
    profitableCloud: "demo-cost-profitable-cloud",
    profitableSaas: "demo-cost-profitable-saas",
    atRiskAi: "demo-cost-at-risk-ai",
    atRiskCloud: "demo-cost-at-risk-cloud",
    atRiskSaas: "demo-cost-at-risk-saas",
    incompleteEstimate: "demo-cost-incomplete-estimate",
    unallocated: "demo-cost-unallocated",
    partial: "demo-cost-partial",
  },
  allocations: {
    profitableAi: "demo-allocation-profitable-ai",
    profitableCloud: "demo-allocation-profitable-cloud",
    profitableSaas: "demo-allocation-profitable-saas",
    atRiskAi: "demo-allocation-at-risk-ai",
    atRiskCloud: "demo-allocation-at-risk-cloud",
    atRiskSaas: "demo-allocation-at-risk-saas",
    incompleteEstimate: "demo-allocation-incomplete-estimate",
    partial: "demo-allocation-partial",
  },
} as const;

export type DemoDataset = {
  /** Anchor instant for every created/updated timestamp (deterministic). */
  timestamp: Date;
  workspace: {
    id: string;
    name: string;
    kind: "COMPANY";
    createdAt: Date;
    updatedAt: Date;
  };
  modules: {
    workspaceId: string;
    moduleKey: ModuleKey;
    enabled: boolean;
    createdAt: Date;
    updatedAt: Date;
  }[];
  onboarding: {
    workspaceId: string;
    createdAt: Date;
    updatedAt: Date;
  };
  onboardingSteps: {
    workspaceId: string;
    step: (typeof ONBOARDING_STEPS)[number];
    status: "SKIPPED";
    decidedAt: Date;
    updatedAt: Date;
  }[];
  clients: {
    id: string;
    workspaceId: string;
    name: string;
    email: string;
    notes: string;
    createdAt: Date;
    updatedAt: Date;
  }[];
  projects: {
    id: string;
    workspaceId: string;
    clientId: string;
    name: string;
    billingReference: string;
    billingModel: "FIXED_PRICE" | "TIME_AND_MATERIALS";
    status: "ACTIVE";
    currency: "EUR";
    startDate: Date;
    notes: string;
    createdAt: Date;
    updatedAt: Date;
  }[];
  documents: {
    id: string;
    workspaceId: string;
    projectId: string;
    clientId: string;
    kind: "INVOICE";
    currency: "EUR";
    amount: string;
    issuedOn: Date;
    dueOn: Date;
    notes: string;
    createdAt: Date;
    updatedAt: Date;
  }[];
  payments: {
    id: string;
    workspaceId: string;
    documentId: string;
    amount: string;
    paidOn: Date;
    notes: string;
    createdAt: Date;
  }[];
  costEntries: {
    id: string;
    workspaceId: string;
    amount: string;
    currency: "EUR";
    actuality: "OBSERVED" | "ESTIMATED";
    sourceKind: "MANUAL";
    sourceEnteredBy: string;
    sourceCapturedAt: Date;
    periodStart: Date;
    periodEnd: Date;
    projectId: string | null;
    tags: string[];
    status: "DRAFT" | "FINALIZED";
    finalizedAt: Date | null;
    notes: string;
    createdAt: Date;
    updatedAt: Date;
  }[];
  allocations: {
    id: string;
    entryId: string;
    amount: string;
    projectId: string;
    createdAt: Date;
    updatedAt: Date;
  }[];
};

function daysFrom(anchor: Date, days: number): Date {
  return new Date(anchor.getTime() + days * DAY_MS);
}

export function buildDemoDataset(anchor: Date): DemoDataset {
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth();
  const monthStart = new Date(Date.UTC(year, month, 1));
  const monthEnd = new Date(Date.UTC(year, month + 1, 0));
  const nextMonthFifth = new Date(Date.UTC(year, month + 1, 5));
  const timestamp = new Date(anchor.getTime() + 9 * HOUR_MS);
  const workspaceId = DEMO_WORKSPACE_ID;
  const sourceEnteredBy = "demo-seed";
  const notes = (text: string) => `Données fictives (démo) — ${text}`;

  const projects = [
    {
      id: DEMO_IDS.projects.profitable,
      workspaceId,
      clientId: DEMO_IDS.clients.atelier,
      name: "Démo — Site vitrine (rentable)",
      billingReference: "DEMO-PROFITABLE",
      billingModel: "FIXED_PRICE" as const,
      status: "ACTIVE" as const,
      currency: "EUR" as const,
      startDate: daysFrom(anchor, -45),
      notes: notes("scénario rentable : facture encaissée, coûts inférieurs au revenu."),
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    {
      id: DEMO_IDS.projects.atRisk,
      workspaceId,
      clientId: DEMO_IDS.clients.nord,
      name: "Démo — Application mobile (à risque)",
      billingReference: "DEMO-AT-RISK",
      billingModel: "TIME_AND_MATERIALS" as const,
      status: "ACTIVE" as const,
      currency: "EUR" as const,
      startDate: daysFrom(anchor, -75),
      notes: notes("scénario à risque : facture échue impayée, coûts supérieurs au revenu."),
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    {
      id: DEMO_IDS.projects.incomplete,
      workspaceId,
      clientId: DEMO_IDS.clients.atelier,
      name: "Démo — Audit technique (incomplet)",
      billingReference: "DEMO-INCOMPLETE",
      billingModel: "FIXED_PRICE" as const,
      status: "ACTIVE" as const,
      currency: "EUR" as const,
      startDate: daysFrom(anchor, -20),
      notes: notes(
        "scénario incomplet : coût estimé en brouillon couvrant deux mois, aucun coût validé.",
      ),
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ];

  const documents = [
    {
      id: DEMO_IDS.documents.profitable,
      workspaceId,
      projectId: DEMO_IDS.projects.profitable,
      clientId: DEMO_IDS.clients.atelier,
      kind: "INVOICE" as const,
      currency: "EUR" as const,
      amount: "4800.00",
      issuedOn: daysFrom(anchor, -15),
      dueOn: daysFrom(anchor, 15),
      notes: notes("facture encaissée — scénario rentable."),
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    {
      id: DEMO_IDS.documents.atRisk,
      workspaceId,
      projectId: DEMO_IDS.projects.atRisk,
      clientId: DEMO_IDS.clients.nord,
      kind: "INVOICE" as const,
      currency: "EUR" as const,
      amount: "2000.00",
      issuedOn: daysFrom(anchor, -40),
      dueOn: daysFrom(anchor, -10),
      notes: notes("facture échue impayée — scénario à risque."),
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    {
      id: DEMO_IDS.documents.incomplete,
      workspaceId,
      projectId: DEMO_IDS.projects.incomplete,
      clientId: DEMO_IDS.clients.atelier,
      kind: "INVOICE" as const,
      currency: "EUR" as const,
      amount: "1500.00",
      issuedOn: daysFrom(anchor, -8),
      dueOn: daysFrom(anchor, 20),
      notes: notes("facture ouverte — scénario incomplet."),
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ];

  const costEntry = (input: {
    id: string;
    amount: string;
    projectId: string | null;
    tags: readonly string[];
    status: "DRAFT" | "FINALIZED";
    actuality?: "OBSERVED" | "ESTIMATED";
    periodEnd?: Date;
    notes: string;
  }) => ({
    id: input.id,
    workspaceId,
    amount: input.amount,
    currency: "EUR" as const,
    actuality: input.actuality ?? ("OBSERVED" as const),
    sourceKind: "MANUAL" as const,
    sourceEnteredBy,
    sourceCapturedAt: timestamp,
    periodStart: monthStart,
    periodEnd: input.periodEnd ?? monthEnd,
    projectId: input.projectId,
    tags: [...input.tags, "demo"],
    status: input.status,
    finalizedAt: input.status === "FINALIZED" ? timestamp : null,
    notes: notes(input.notes),
    createdAt: timestamp,
    updatedAt: timestamp,
  });

  const costEntries = [
    costEntry({
      id: DEMO_IDS.costs.profitableAi,
      amount: "420.00",
      projectId: DEMO_IDS.projects.profitable,
      tags: ["ai"],
      status: "FINALIZED",
      notes: "coût IA validé — scénario rentable.",
    }),
    costEntry({
      id: DEMO_IDS.costs.profitableCloud,
      amount: "480.00",
      projectId: DEMO_IDS.projects.profitable,
      tags: ["cloud"],
      status: "FINALIZED",
      notes: "coût cloud validé — scénario rentable.",
    }),
    costEntry({
      id: DEMO_IDS.costs.profitableSaas,
      amount: "300.00",
      projectId: DEMO_IDS.projects.profitable,
      tags: ["saas"],
      status: "FINALIZED",
      notes: "abonnement SaaS validé — scénario rentable.",
    }),
    costEntry({
      id: DEMO_IDS.costs.atRiskAi,
      amount: "1400.00",
      projectId: DEMO_IDS.projects.atRisk,
      tags: ["ai"],
      status: "FINALIZED",
      notes: "coût IA validé — scénario à risque.",
    }),
    costEntry({
      id: DEMO_IDS.costs.atRiskCloud,
      amount: "900.00",
      projectId: DEMO_IDS.projects.atRisk,
      tags: ["cloud"],
      status: "FINALIZED",
      notes: "coût cloud validé — scénario à risque.",
    }),
    costEntry({
      id: DEMO_IDS.costs.atRiskSaas,
      amount: "700.00",
      projectId: DEMO_IDS.projects.atRisk,
      tags: ["saas"],
      status: "FINALIZED",
      notes: "abonnement SaaS validé — scénario à risque.",
    }),
    costEntry({
      id: DEMO_IDS.costs.incompleteEstimate,
      amount: "900.00",
      projectId: DEMO_IDS.projects.incomplete,
      tags: ["cloud"],
      status: "DRAFT",
      actuality: "ESTIMATED",
      periodEnd: nextMonthFifth,
      notes: "coût estimé en brouillon couvrant deux mois — scénario incomplet.",
    }),
    costEntry({
      id: DEMO_IDS.costs.unallocated,
      amount: "700.00",
      projectId: null,
      tags: [],
      status: "DRAFT",
      notes: "coût en brouillon sans aucune affectation — scénario non réparti.",
    }),
    costEntry({
      id: DEMO_IDS.costs.partial,
      amount: "1000.00",
      projectId: null,
      tags: ["cloud"],
      status: "DRAFT",
      notes: "coût en brouillon partiellement affecté — scénario non réparti.",
    }),
  ];

  const allocation = (id: string, entryId: string, amount: string, projectId: string) => ({
    id,
    entryId,
    amount,
    projectId,
    createdAt: timestamp,
    updatedAt: timestamp,
  });

  const allocations = [
    allocation(
      DEMO_IDS.allocations.profitableAi,
      DEMO_IDS.costs.profitableAi,
      "420.00",
      DEMO_IDS.projects.profitable,
    ),
    allocation(
      DEMO_IDS.allocations.profitableCloud,
      DEMO_IDS.costs.profitableCloud,
      "480.00",
      DEMO_IDS.projects.profitable,
    ),
    allocation(
      DEMO_IDS.allocations.profitableSaas,
      DEMO_IDS.costs.profitableSaas,
      "300.00",
      DEMO_IDS.projects.profitable,
    ),
    allocation(
      DEMO_IDS.allocations.atRiskAi,
      DEMO_IDS.costs.atRiskAi,
      "1400.00",
      DEMO_IDS.projects.atRisk,
    ),
    allocation(
      DEMO_IDS.allocations.atRiskCloud,
      DEMO_IDS.costs.atRiskCloud,
      "900.00",
      DEMO_IDS.projects.atRisk,
    ),
    allocation(
      DEMO_IDS.allocations.atRiskSaas,
      DEMO_IDS.costs.atRiskSaas,
      "700.00",
      DEMO_IDS.projects.atRisk,
    ),
    allocation(
      DEMO_IDS.allocations.incompleteEstimate,
      DEMO_IDS.costs.incompleteEstimate,
      "900.00",
      DEMO_IDS.projects.incomplete,
    ),
    allocation(
      DEMO_IDS.allocations.partial,
      DEMO_IDS.costs.partial,
      "400.00",
      DEMO_IDS.projects.atRisk,
    ),
  ];

  return {
    timestamp,
    workspace: {
      id: workspaceId,
      name: DEMO_WORKSPACE_NAME,
      kind: "COMPANY",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    modules: DEMO_MODULE_KEYS.map((moduleKey) => ({
      workspaceId,
      moduleKey,
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    })),
    onboarding: {
      workspaceId,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    onboardingSteps: ONBOARDING_STEPS.map((step) => ({
      workspaceId,
      step,
      status: "SKIPPED" as const,
      decidedAt: timestamp,
      updatedAt: timestamp,
    })),
    clients: [
      {
        id: DEMO_IDS.clients.atelier,
        workspaceId,
        name: "Client Démo — Atelier Lumen",
        email: "atelier@example.test",
        notes: notes("client fictif du scénario rentable et incomplet."),
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      {
        id: DEMO_IDS.clients.nord,
        workspaceId,
        name: "Client Démo — Maison Nord",
        email: "nord@example.test",
        notes: notes("client fictif du scénario à risque."),
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    projects,
    documents,
    payments: [
      {
        id: DEMO_IDS.payments.profitable,
        workspaceId,
        documentId: DEMO_IDS.documents.profitable,
        amount: "4800.00",
        paidOn: daysFrom(anchor, -5),
        notes: notes("encaissement intégral — scénario rentable."),
        createdAt: timestamp,
      },
    ],
    costEntries,
    allocations,
  };
}
