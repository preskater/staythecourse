import Decimal from "decimal.js";
import { describe, expect, it, vi } from "vitest";

/**
 * Invariant 1 — owner scoping.
 *
 * Every repository function that reaches the database must open with a query scoped to
 * the owner: `workspaceId` (M7-04) or `userId` in its `where` (or in the `data` it
 * creates), directly or through a relation (`account: { userId }`). An identifier sent by a browser is then simply
 * not found for anyone else. Writes keyed by a row id are fine *after* such a check,
 * which is why only the first wave of queries is examined: the fake client records the
 * queries a function issues, then stops it.
 */

/** The scope owner the invariant looks for in `where` and `data`. */
const OWNER = "owner-invariant";

/** The `Viewer` a scope-aware repository function receives (M8-02). */
const VIEWER = { workspaceId: OWNER, userId: OWNER };

type RecordedQuery = { model: string; method: string; args: unknown };
const recorded: RecordedQuery[] = [];

class StopAfterQuery extends Error {}

function fakeModel(model: string) {
  return new Proxy(
    {},
    {
      get: (_target, method: string) => (args: unknown) => {
        recorded.push({ model, method, args });
        return Promise.reject(new StopAfterQuery());
      },
    },
  );
}

const fakeClient: unknown = new Proxy(
  {},
  {
    get: (_target, key: string) => {
      if (key === "$transaction") {
        return (work: unknown) =>
          typeof work === "function" ? work(fakeClient) : Promise.all(work as unknown[]);
      }
      if (key.startsWith("$")) return () => Promise.reject(new StopAfterQuery());
      return fakeModel(key);
    },
  },
);

vi.mock("@/lib/db", () => ({ getPrisma: () => fakeClient }));
// A fictitious key, only so `upsertConnection` can encrypt its placeholder token.
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  getServerEnv: () => ({ INTEGRATION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") }),
}));

/** Keys that scope a row: the owner, or since M7-04 the workspace the guard resolved. */
const SCOPE_KEYS = new Set(["userId", "workspaceId"]);

/** True when `userId: OWNER` or `workspaceId: OWNER` appears anywhere in the value. */
function mentionsOwner(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, item]) => (SCOPE_KEYS.has(key) && item === OWNER) || mentionsOwner(item),
  );
}

function isScoped(query: RecordedQuery): boolean {
  const args = (query.args ?? {}) as Record<string, unknown>;
  // On the user table the owner is the row itself.
  if (query.model === "user" && (args.where as { id?: unknown } | undefined)?.id === OWNER) {
    return true;
  }
  return mentionsOwner(args.where) || mentionsOwner(args.data) || mentionsOwner(args.create);
}

/**
 * Functions that legitimately do not open with an owner-scoped query, each with its
 * reason. Anything new must either be scoped or be added here deliberately.
 */
/** Shape a budget recommendation repository test can pass before its first query. */
const BUDGET_RECOMMENDATION_FIXTURE = {
  kind: "BUDGET_ENVELOPE",
  subjectKey: "cat-fixture|EUR",
  periodKey: "2026-01",
  formulaVersion: 1,
  confidence: "LOW",
  categoryId: "cat-fixture",
  categoryName: "Fixture",
  categoryKind: "EXPENSE",
  currency: "EUR",
  targetYear: 2026,
  targetMonth: 1,
  proposedAmount: new Decimal("12.34"),
  currentBudget: null,
  proposedAction: {
    type: "BUDGET_ENVELOPE",
    categoryId: "cat-fixture",
    categoryName: "Fixture",
    categoryKind: "EXPENSE",
    currency: "EUR",
    year: 2026,
    month: 1,
    amount: "12.34",
  },
  evidence: {},
};

const AI_SPEND_RECOMMENDATION_FIXTURE = {
  kind: "AI_SPEND_THRESHOLD",
  subjectKey: "workspace||EUR",
  periodKey: "2026-01",
  formulaVersion: 1,
  confidence: "LOW",
  scope: { dimension: "workspace", dimensionValue: "", currency: "EUR" },
  targetYear: 2026,
  targetMonth: 1,
  proposedAmount: new Decimal("12.34"),
  currentBudget: null,
  proposedAction: {
    type: "AI_SPEND_THRESHOLD",
    dimension: "workspace",
    dimensionValue: "",
    currency: "EUR",
    year: 2026,
    month: 1,
    amount: "12.34",
  },
  evidence: {},
};

const MODEL_ROUTING_RECOMMENDATION_FIXTURE = {
  kind: "MODEL_ROUTING",
  subjectKey: "IMPLEMENTATION|EUR|anthropic/expensive|openai/cheap",
  periodKey: "2026-01",
  formulaVersion: 1,
  confidence: "LOW",
  taskType: "IMPLEMENTATION",
  currency: "EUR",
  from: { provider: "anthropic", model: "expensive" },
  to: { provider: "openai", model: "cheap" },
  proposedAction: {
    type: "MODEL_ROUTING",
    taskType: "IMPLEMENTATION",
    from: { provider: "anthropic", model: "expensive" },
    to: { provider: "openai", model: "cheap" },
    currency: "EUR",
    fromCostPerSuccess: "10.00",
    toCostPerSuccess: "5.00",
  },
  evidence: {},
};

const INTERVENTION_RECOMMENDATION_FIXTURE = {
  kind: "COMMERCIAL_INTERVENTION",
  subjectKey: "SCOPE_REVIEW|project-fixture|EUR",
  periodKey: "2026-01",
  formulaVersion: 1,
  confidence: "LOW",
  intervention: "SCOPE_REVIEW",
  projectId: "project-fixture",
  clientId: null,
  currency: "EUR",
  proposedAction: {
    type: "COMMERCIAL_INTERVENTION",
    intervention: "SCOPE_REVIEW",
    subjectId: "project-fixture",
    currency: "EUR",
    observedValue: "10.0",
  },
  evidence: {},
};

const INTERVENTION_DRAFT_FIXTURE = {
  kind: "NOTE",
  title: "Note fixture",
  body: "Corps fixture",
  projectId: "project-fixture",
  clientId: null,
  currency: "EUR",
};

const NOT_OWNER_SCOPED: Record<string, string> = {
  // Identity: these find *who* the owner is, before any owner exists in the request.
  "identity.findOwnerByEmail": "sign-in lookup by email",
  "identity.findOwnerById": "session lookup by the id of a signed token",
  "identity.countOwners": "single-owner bootstrap check",
  "identity.upsertOwner": "seed script, keyed by email",
  "identity.ensureDefaultWorkspace": "workspace id derived from the owner id; membership keyed by userId",
  // Invitation acceptance is authorised by the bearer token, not by a session scope:
  // the lookup by digest is the check, and the writes are keyed by the row it returned.
  "identity.findWorkspaceInvitationByTokenHash": "bearer-token lookup; the token is the secret",
  "identity.acceptWorkspaceInvitation": "keyed by the invitation resolved from the bearer token",
  "identity.registerAndAcceptWorkspaceInvitation": "keyed by the invitation resolved from the bearer token",
  // Synchronisation writes run after `findConnectionForSync(userId, id)`, keyed by the
  // connection or run that check returned.
  "integrations.saveSnapshots": "keyed by an owner-checked connection",
  "integrations.saveIssues": "keyed by an owner-checked connection",
  "integrations.saveMilestones": "keyed by an owner-checked connection",
  "integrations.markSyncSuccess": "keyed by an owner-checked connection",
  "integrations.markSyncFailure": "keyed by an owner-checked connection",
  "integrations.startSyncRun": "keyed by an owner-checked connection",
  "integrations.finishSyncRun": "keyed by a run started for an owner-checked connection",
  "integrations.listCacheEntries": "keyed by an owner-checked connection (DA-04 cache)",
  "integrations.saveCacheChecks": "keyed by an owner-checked connection (DA-04 cache)",
  "integrations.saveCiRuns": "keyed by an owner-checked connection (DA-03 CI)",
  "integrations.saveCiBilling": "keyed by an owner-checked connection (M14-04 billing)",
  "integrations.saveCiQuota": "keyed by an owner-checked connection (M14-05 quota)",
  "integrations.saveDelivery": "keyed by an owner-checked connection (M14-02 delivery)",
  // Rows already resolved for the owner by the calling action.
  "budget.createImportedTransactions": "rows carry the owner id, validated by the import action",
  "realEstate.createCashflow": "keyed by a property the action found with findProperty(userId, id)",
  "realEstate.createLoan": "keyed by a property the action found with findProperty(userId, id)",
};

/**
 * Arguments for one call: the owner first (as an `input` object for functions taking
 * one), then tolerant placeholders.
 */
function argumentsFor(name: string, fn: (...args: unknown[]) => unknown): unknown[] {
  const date = new Date("2026-01-15T00:00:00.000Z");
  const input = new Proxy(
    { userId: OWNER, workspaceId: OWNER },
    {
      get: (target, key) => {
        if (key in target) return target[key as keyof typeof target];
        if (typeof key !== "string" || key === "then") return undefined;
        return placeholderFor(key, date);
      },
    },
  );
  const special: Record<string, unknown[]> = {
    deleteWorkDay: [OWNER, date],
    dismissAlert: [VIEWER, "fixture", date],
    createImportedTransactions: [[{ userId: OWNER }]],
    applyAlertPlan: [
      VIEWER,
      { creates: [{ kind: "fixture", fingerprint: "fixture", inputs: {} }], refreshes: [], reopens: [], resolves: [] },
      date,
    ],
    saveAlertRules: [OWNER, [{ kind: "fixture", enabled: true }]],
    copyBudgets: [
      VIEWER,
      { from: { year: 2026, month: 1 }, to: { year: 2026, month: 2 } },
    ],
    listCostEntries: [OWNER, {}],
    upsertAiCostLines: [
      OWNER,
      {
        connectionKey: "fixture",
        provider: "OPENAI",
        records: [
          {
            externalId: "fixture",
            scopeId: null,
            model: null,
            periodStart: date,
            periodEnd: date,
            amount: "12.34",
            currency: "USD",
            dimensions: {},
          },
        ],
        fetchedAt: date,
      },
    ],
    upsertAiUsageLines: [
      OWNER,
      {
        connectionKey: "fixture",
        provider: "ANTHROPIC",
        records: [
          {
            externalId: "fixture",
            scopeId: null,
            model: "fixture",
            periodStart: date,
            periodEnd: date,
            inputTokens: 1,
            outputTokens: 1,
            cachedInputTokens: null,
            reasoningTokens: null,
            requests: null,
            dimensions: {},
          },
        ],
        fetchedAt: date,
      },
    ],
    createCostEntry: [
      OWNER,
      {
        amount: new Decimal("12.34"),
        currency: "EUR",
        actuality: "observed",
        source: { kind: "manual", enteredBy: "fixture", capturedAt: date },
        periodStart: date,
        periodEnd: date,
        notes: null,
        dimensions: { projectId: "fixture" },
      },
    ],
    updateCostEntry: [
      OWNER,
      "fixture",
      {
        amount: new Decimal("12.34"),
        currency: "EUR",
        actuality: "observed",
        source: { kind: "manual", enteredBy: "fixture", capturedAt: date },
        periodStart: date,
        periodEnd: date,
        notes: null,
        dimensions: { projectId: "fixture" },
      },
    ],
    createCostAllocation: [
      OWNER,
      {
        entryId: "fixture",
        amount: new Decimal("1.00"),
        dimensions: { projectId: "fixture" },
      },
    ],
    updateCostAllocation: [
      OWNER,
      "fixture",
      { amount: new Decimal("1.00"), dimensions: { projectId: "fixture" } },
    ],
    createImportedCostEntries: [
      OWNER,
      [
        {
          importKey: "fixture",
          input: {
            amount: "12.34",
            currency: "EUR",
            actuality: "observed",
            source: { kind: "import", importId: "fixture", rowNumber: 2, capturedAt: date },
            periodStart: date,
            periodEnd: date,
            notes: "fixture",
          },
        },
      ],
    ],
    createAgent: [
      OWNER,
      {
        name: "fixture",
        config: { modelPolicy: { primary: { provider: "p", model: "m" } }, ownerId: "fixture" },
      },
    ],
    updateAgentConfig: [
      OWNER,
      "fixture",
      { modelPolicy: { primary: { provider: "p", model: "m" } }, ownerId: "fixture" },
    ],
    updateAgentDetails: [OWNER, "fixture", { status: "PAUSED" }],
    recordExchangeRate: [
      {
        workspaceId: OWNER,
        baseCurrency: "USD",
        quoteCurrency: "EUR",
        rate: new Decimal("0.9234567891"),
        rateDate: date,
        source: { kind: "manual", enteredBy: "fixture", capturedAt: date },
      },
    ],
    findExchangeRateSnapshot: [
      OWNER,
      { baseCurrency: "USD", quoteCurrency: "EUR", asOf: date },
    ],
    readAiBudgetSpend: [
      OWNER,
      [{ id: "fixture", dimension: "project", dimensionValue: "fixture", amount: new Decimal("1.00"), currency: "EUR" }],
      date,
      date,
    ],
    readSubscriptionMetered: [
      OWNER,
      [{ id: "fixture", provider: "fixture", currency: "EUR", frequency: "MONTHLY", startDate: date, cancelledOn: null, allowance: new Decimal("1.00") }],
      new Date("2026-02-01T00:00:00.000Z"),
    ],
    applyBudgetRecommendationDecision: [
      VIEWER,
      { recommendation: BUDGET_RECOMMENDATION_FIXTURE },
    ],
    dismissBudgetRecommendationDecision: [
      VIEWER,
      { recommendation: BUDGET_RECOMMENDATION_FIXTURE },
    ],
    snoozeBudgetRecommendationDecision: [
      VIEWER,
      { recommendation: BUDGET_RECOMMENDATION_FIXTURE, snoozedUntil: date },
    ],
    listRecommendationRecurring: [VIEWER, { year: 2026, month: 1 }],
    applyAiSpendRecommendationDecision: [
      VIEWER,
      { recommendation: AI_SPEND_RECOMMENDATION_FIXTURE },
    ],
    dismissAiSpendRecommendationDecision: [
      VIEWER,
      { recommendation: AI_SPEND_RECOMMENDATION_FIXTURE },
    ],
    snoozeAiSpendRecommendationDecision: [
      VIEWER,
      { recommendation: AI_SPEND_RECOMMENDATION_FIXTURE, snoozedUntil: date },
    ],
    listAiRecommendationHistory: [OWNER, { from: date, to: date }],
    readAiScopeSpend: [
      OWNER,
      { dimension: "workspace", dimensionValue: "", currency: "EUR" },
      { from: date, to: date },
    ],
    readWasteInputs: [OWNER, "2026-01", { includeAgents: true }],
    readWasteReport: [OWNER, "2026-01", { includeAgents: true }],
    listRevenueDocumentsBounded: [OWNER, 100],
    listInterventionPullRequests: [OWNER, { from: date, toExclusive: date }],
    listInterventionReworkSignals: [OWNER, { from: date, toExclusive: date }],
    listInterventionDrafts: [VIEWER, ["recommendation-fixture"]],
    applyCommercialInterventionDecision: [
      VIEWER,
      {
        recommendation: INTERVENTION_RECOMMENDATION_FIXTURE,
        draft: INTERVENTION_DRAFT_FIXTURE,
      },
    ],
    dismissCommercialInterventionDecision: [
      VIEWER,
      { recommendation: INTERVENTION_RECOMMENDATION_FIXTURE },
    ],
    snoozeCommercialInterventionDecision: [
      VIEWER,
      { recommendation: INTERVENTION_RECOMMENDATION_FIXTURE, snoozedUntil: date },
    ],
    applyModelRoutingRecommendationDecision: [
      VIEWER,
      { recommendation: MODEL_ROUTING_RECOMMENDATION_FIXTURE },
    ],
    dismissModelRoutingRecommendationDecision: [
      VIEWER,
      { recommendation: MODEL_ROUTING_RECOMMENDATION_FIXTURE },
    ],
    snoozeModelRoutingRecommendationDecision: [
      VIEWER,
      { recommendation: MODEL_ROUTING_RECOMMENDATION_FIXTURE, snoozedUntil: date },
    ],
    readForecastInputs: [OWNER, { start: date, end: date, today: date }],
    readCostExplorer: [
      OWNER,
      { dimensions: {}, from: date, to: date, groupBy: "provider", page: 1 },
    ],
    saveBillingCredential: [
      OWNER,
      {
        provider: "STRIPE",
        instanceUrl: "",
        token: "fixture",
        accountLabel: "fixture",
        grantedScopes: null,
        live: false,
        validatedAt: date,
      },
    ],
    upsertBillingCustomers: [
      OWNER,
      {
        connectionId: "fixture",
        records: [
          {
            source: { provider: "STRIPE", instanceUrl: "", externalId: "fixture", url: null },
            name: null,
            createdAt: date,
          },
        ],
        fetchedAt: date,
      },
    ],
    upsertBillingInvoices: [
      OWNER,
      {
        connectionId: "fixture",
        records: [
          {
            source: { provider: "STRIPE", instanceUrl: "", externalId: "fixture", url: null },
            kind: "INVOICE",
            creditNoteForId: null,
            customerId: null,
            number: null,
            status: "OPEN",
            currency: "EUR",
            total: "1.00",
            tax: null,
            amountPaid: "0.00",
            amountDue: "1.00",
            issuedAt: null,
            dueAt: null,
            metadata: {},
            lines: [],
          },
        ],
        fetchedAt: date,
      },
    ],
    upsertBillingPayments: [
      OWNER,
      {
        connectionId: "fixture",
        records: [
          {
            source: { provider: "STRIPE", instanceUrl: "", externalId: "fixture", url: null },
            invoiceId: null,
            customerId: null,
            status: "SUCCEEDED",
            amount: "1.00",
            currency: "EUR",
            createdAt: date,
          },
        ],
        fetchedAt: date,
      },
    ],
    upsertBillingRefunds: [
      OWNER,
      {
        connectionId: "fixture",
        records: [
          {
            source: { provider: "STRIPE", instanceUrl: "", externalId: "fixture", url: null },
            paymentId: "fixture",
            invoiceId: null,
            status: "SUCCEEDED",
            amount: "1.00",
            currency: "EUR",
            createdAt: date,
          },
        ],
        fetchedAt: date,
      },
    ],
    sumBillingCash: [OWNER, { connectionId: "fixture", start: date, end: date }],
  };
  if (special[name]) return special[name];
  const args = /^async function \w+\(\s*input\b/.test(fn.toString())
    ? [input]
    : [OWNER, "fixture", input, "fixture", date];

  // Scope-aware functions take a `Viewer` first: substitute the object, keep the rest.
  return /^async function \w+\(\s*viewer\b/.test(fn.toString())
    ? [VIEWER, ...args.slice(1)]
    : args;
}

/** A value of the right shape for a field, guessed from its name. */
function placeholderFor(key: string, date: Date): unknown {
  if (key === "viewer") return VIEWER;
  if (/amount|rate|hours|target|threshold|principal|price|value|cost|balance/i.test(key)) {
    return new Decimal("12.34");
  }
  if (/date|day|at$|on$|asof$|^from$|^to$|^now$|start|end|until/i.test(key)) return date;
  if (/^(is|has)[A-Z]|reconciled|archived|enabled|prune/.test(key)) return false;
  if (/s$/.test(key)) return [];
  if (/currency/i.test(key)) return "EUR";
  if (/count|limit|take|skip|number|^months?$|^year$/i.test(key)) return 1;
  return "fixture";
}

const MODULES = {
  budget: () => import("@/modules/budget/repository"),
  realEstate: () => import("@/modules/real-estate/repository"),
  microBusiness: () => import("@/modules/micro-business/repository"),
  alerts: () => import("@/modules/alerts/repository"),
  audit: () => import("@/modules/audit/repository"),
  recommendations: () => import("@/modules/recommendations/repository"),
  identity: () => import("@/modules/identity/repository"),
  integrations: () => import("@/modules/integrations/repository"),
  integrationsWaste: () => import("@/modules/integrations/waste.repository"),
  microBusinessInterventions: () => import("@/modules/micro-business/interventions.repository"),
  aiCosts: () => import("@/modules/ai-costs/repository"),
  projectMappings: () => import("@/modules/micro-business/mapping.repository"),
  profitability: () => import("@/modules/profitability/repository"),
  aiSubscriptions: () => import("@/modules/ai-costs/subscription.repository"),
  aiConnections: () => import("@/modules/ai-costs/connections.repository"),
  agents: () => import("@/modules/agents/repository"),
  billingConnections: () => import("@/modules/micro-business/billing-connections.repository"),
  billing: () => import("@/modules/micro-business/billing.repository"),
  billingMatching: () => import("@/modules/micro-business/billing-matching.repository"),
  cashForecast: () => import("@/modules/micro-business/cash-forecast.repository"),
};

async function firstQueriesOf(fn: (...args: unknown[]) => unknown, name: string) {
  recorded.length = 0;
  try {
    await fn(...argumentsFor(name, fn));
  } catch (error) {
    // The stop signal, or a function giving up on a placeholder before any query.
    void error;
  }
  return [...recorded];
}

describe("invariant: owner scoping of repository access", () => {
  for (const [moduleName, load] of Object.entries(MODULES)) {
    it(`${moduleName}: every function opens with an owner-scoped query`, async () => {
      const exported = Object.entries(await load()).filter(
        (entry): entry is [string, (...args: unknown[]) => unknown] => typeof entry[1] === "function",
      );
      expect(exported.length).toBeGreaterThan(0);

      const unscoped: string[] = [];
      const unexercised: string[] = [];

      for (const [name, fn] of exported) {
        const key = `${moduleName}.${name}`;
        if (key in NOT_OWNER_SCOPED) continue;

        const queries = await firstQueriesOf(fn, name);
        if (queries.length === 0) {
          // Pure helpers exported next to the queries (no database access at all).
          if (fn.length === 0 || /getPrisma/.test(fn.toString()) === false) continue;
          unexercised.push(key);
          continue;
        }
        for (const query of queries) {
          if (!isScoped(query)) unscoped.push(`${key} → ${query.model}.${query.method}`);
        }
      }

      expect(unscoped, "queries without the owner").toEqual([]);
      expect(unexercised, "functions the fake client never reached").toEqual([]);
    });
  }

  it("lists only functions that exist (no stale exemption)", async () => {
    const existing = new Set<string>();
    for (const [moduleName, load] of Object.entries(MODULES)) {
      for (const name of Object.keys(await load())) existing.add(`${moduleName}.${name}`);
    }
    expect(Object.keys(NOT_OWNER_SCOPED).filter((key) => !existing.has(key))).toEqual([]);
  });

  it("negative control: a repository function reading by id alone is caught end to end", async () => {
    const { getPrisma } = await import("@/lib/db");
    async function leakyFindTransaction(userId: string, transactionId: string) {
      void userId;
      return getPrisma().transaction.findFirst({ where: { id: transactionId } });
    }

    const queries = await firstQueriesOf(leakyFindTransaction as (...args: unknown[]) => unknown, "leaky");
    expect(queries).toHaveLength(1);
    expect(queries.every(isScoped)).toBe(false);
  });

  it("negative control: a query keyed by id alone is flagged", () => {
    expect(isScoped({ model: "transaction", method: "findFirst", args: { where: { id: "x" } } })).toBe(false);
    expect(
      isScoped({ model: "transaction", method: "findFirst", args: { where: { id: "x", userId: "someone-else" } } }),
    ).toBe(false);
    expect(
      isScoped({ model: "transaction", method: "findFirst", args: { where: { account: { userId: OWNER } } } }),
    ).toBe(true);
  });
});
