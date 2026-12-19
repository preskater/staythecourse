import { readFile } from "node:fs/promises";
import Decimal from "decimal.js";
import { getPrisma } from "../../src/lib/db";
import { hashPassword } from "../../src/lib/auth/password";
import type { SessionUser } from "../../src/lib/auth/guard";
import { parseDateOnly } from "../../src/lib/dates";
import { formatMoney, money } from "../../src/lib/money";
import type { ModuleKey } from "../../src/modules/catalog/catalog";
import type { WorkspaceKind, WorkspaceRole } from "../../src/modules/identity/workspace";
import { createCostEntry, createCostAllocation } from "../../src/modules/ai-costs/repository";
import { importOpenAiCosts } from "../../src/modules/ai-costs/openai-import";
import {
  createAccount,
  createCategory,
  createTransaction,
} from "../../src/modules/budget/repository";
import { synchroniseConnection } from "../../src/jobs/sync";
import { saveCiMinuteRate } from "../../src/modules/integrations/actions-costs.repository";
import { readEngineeringReport } from "../../src/modules/integrations/engineering.repository";
import { ProviderError } from "../../src/modules/integrations/adapter";
import { upsertConnection } from "../../src/modules/integrations/repository";
import { ingestTimeEntries } from "../../src/modules/integrations/time.repository";
import {
  createBusinessExpense,
  createClient,
  createProject,
  createRevenueDocument,
  createRevenueMovement,
  upsertInternalCostRate,
} from "../../src/modules/micro-business/repository";
import { createProjectMapping } from "../../src/modules/micro-business/mapping.repository";
import { loadCashForecastData } from "../../src/modules/micro-business/cash-forecast.repository";
import { computeCashForecast } from "../../src/modules/micro-business/cash-forecast";
import {
  getProjectProfitability,
  ProfitabilityForbiddenError,
} from "../../src/modules/profitability/service";

/**
 * Deterministic end-to-end profitability scenario (M19-05).
 *
 * Runs against the throwaway stack started by
 * `scripts/e2e/test-profitability-scenario.sh`: real PostgreSQL, real migrations,
 * real modules/repositories/jobs, real Next server for sessions and export routes.
 * Provider transport is mocked through injected `fetch`; every value is fictitious
 * and every date is fixed (month 2026-12) so the assertions never depend on the day
 * CI runs.
 *
 * Chain proven: AI provider import -> ledger allocation; GitHub sync -> CI derived
 * cost; canonical time entry + internal rate -> labour; invoice + payment -> revenue
 * and cash forecast; ledger allocation -> profitability v1 margin; CSV/Markdown
 * exports, roles, record/workspace scopes, audit trail and secret hygiene.
 *
 * Known gaps on main, deliberately documented here instead of hidden:
 * - M15-02 forecast-at-completion is not implemented; the M16-04 cash forecast is
 *   asserted instead.
 * - AI provider lines and time entries are not automatically booked into the ledger;
 *   the scenario books the imported AI amount and the derived labour amount as
 *   explicit ledger entries, as a user would, before computing margin.
 */

// ---------------------------------------------------------------------------
// Fixed calendar data and fictitious secrets
// ---------------------------------------------------------------------------

const MONTH_START = parseDateOnly("2026-12-01");
const MONTH_END = parseDateOnly("2026-12-31");
const NEXT_MONTH_START = parseDateOnly("2027-01-01");
const FORECAST_AS_OF = parseDateOnly("2026-12-20");
const TIME_ZONE = "Europe/Paris";
const FIXED_INSTANT = new Date("2026-12-19T09:00:00.000Z");

const SECRETS = {
  githubToken: "ghp_fictitiousProfitabilityScenarioToken0123456789",
  otherGithubToken: "ghp_fictitiousOtherWorkspaceToken0123456789",
  openaiKey: "sk-fictitious-profitability-scenario-key",
  memberPassword: "Member-Fictitious-2026",
  viewerPassword: "Viewer-Fictitious-2026",
  otherPassword: "Other-Fictitious-2026",
} as const;

const MEMBER_EMAIL = "member@example.test";
const VIEWER_EMAIL = "viewer@example.test";
const OTHER_EMAIL = "other@example.test";
const OTHER_WORKSPACE_ID = "ws-e2e-other";
const REPOSITORY = "fictitious-org/app-fictif";

// ---------------------------------------------------------------------------
// Assertions and small utilities
// ---------------------------------------------------------------------------

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for the profitability scenario.`);
  return value;
}

function check(condition: unknown, label: string, detail?: string): asserts condition {
  if (!condition) {
    throw new Error(`Scenario assertion failed: ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function expectEqual<T>(label: string, actual: T, expected: T): void {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `Scenario assertion failed: ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function expectDecimal(label: string, actual: { toFixed(digits: number): string }, expected: string): void {
  expectEqual(label, actual.toFixed(2), expected);
}

/** JSON text with sorted keys: PostgreSQL jsonb does not preserve insertion order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

function step(label: string): void {
  console.log(`\n== ${label}`);
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// ---------------------------------------------------------------------------
// Provider transport mocks (no network)
// ---------------------------------------------------------------------------

const REPOSITORY_FIXTURE = {
  id: 4242,
  full_name: REPOSITORY,
  html_url: `https://github.test/${REPOSITORY}`,
  private: true,
  default_branch: "main",
  language: "TypeScript",
  stargazers_count: 1,
  open_issues_count: 0,
  pushed_at: "2026-12-10T09:00:00Z",
  description: null,
  topics: [],
};

const WORKFLOW_RUN = {
  id: 9001,
  name: "Tests fictifs",
  head_branch: "main",
  status: "completed",
  conclusion: "success",
  html_url: `https://github.test/${REPOSITORY}/actions/runs/9001`,
  run_attempt: 1,
  event: "push",
  run_started_at: "2026-12-10T10:00:00Z",
  updated_at: "2026-12-10T12:15:00Z",
};

const UBUNTU_JOB = {
  id: 7001,
  name: "build",
  status: "completed",
  conclusion: "success",
  labels: ["ubuntu-latest"],
  run_attempt: 1,
  started_at: "2026-12-10T10:00:00Z",
  completed_at: "2026-12-10T10:30:00Z",
};

// Same run, an OS without a configured minute rate: the derivation must not invent a cost.
const WINDOWS_JOB = {
  id: 7002,
  name: "tests-windows",
  status: "completed",
  conclusion: "success",
  labels: ["windows-latest"],
  run_attempt: 1,
  started_at: "2026-12-10T12:00:00Z",
  completed_at: "2026-12-10T12:10:00Z",
};

function createGitHubFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.github.com") {
      throw new Error(`unexpected GitHub host: ${url.hostname}`);
    }
    if (url.pathname === "/user/repos") {
      return jsonResponse([REPOSITORY_FIXTURE]);
    }
    if (url.pathname === `/repos/${REPOSITORY}/issues`) {
      return jsonResponse([]);
    }
    if (url.pathname === `/repos/${REPOSITORY}/milestones`) {
      return jsonResponse([]);
    }
    if (url.pathname === `/repos/${REPOSITORY}/actions/runs`) {
      return jsonResponse({ workflow_runs: [WORKFLOW_RUN] });
    }
    if (url.pathname === `/repos/${REPOSITORY}/actions/runs/9001/jobs`) {
      return jsonResponse({ jobs: [UBUNTU_JOB, WINDOWS_JOB] });
    }
    if (url.pathname === "/graphql" && init?.method === "POST") {
      return jsonResponse({
        data: {
          repository: {
            pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] },
            releases: { nodes: [] },
            deployments: { nodes: [] },
          },
        },
      });
    }
    throw new Error(`unexpected GitHub request: ${url.pathname}`);
  }) as typeof fetch;
}

function unauthorizedGitHubFetch(): typeof fetch {
  return (async () =>
    jsonResponse({ message: "Bad credentials" }, 401)) as unknown as typeof fetch;
}

/**
 * OpenAI cost pages: one day bucket with two grouped lines (100 + 20 = 120 EUR),
 * and the ungrouped organisation total of 120 EUR for reconciliation.
 */
function createOpenAiFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.openai.com" || url.pathname !== "/v1/organization/costs") {
      throw new Error(`unexpected OpenAI request: ${url.hostname}${url.pathname}`);
    }
    const bucketStart = Math.floor(MONTH_START.getTime() / 1000);
    const bucketEnd = bucketStart + 86_400;
    const grouped = url.searchParams.getAll("group_by").length > 0;
    const results = grouped
      ? [
          { amount: { value: 100, currency: "eur" }, project_id: "proj-fictif-alpha", line_item: "gpt-fictif input" },
          { amount: { value: 20, currency: "eur" }, project_id: "proj-fictif-beta", line_item: "gpt-fictif output" },
        ]
      : [{ amount: { value: 120, currency: "eur" } }];

    return jsonResponse({
      object: "page",
      data: [{ object: "bucket", start_time: bucketStart, end_time: bucketEnd, results }],
      has_more: false,
      next_page: null,
    });
  }) as typeof fetch;
}

/** First page succeeds; a later page hits the provider rate limit. */
function createPartialOpenAiFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.searchParams.get("page") !== null) {
      return jsonResponse({ error: "rate_limited" }, 429, { "retry-after": "60" });
    }
    const bucketStart = Math.floor(MONTH_START.getTime() / 1000);
    return jsonResponse({
      object: "page",
      data: [
        {
          object: "bucket",
          start_time: bucketStart,
          end_time: bucketStart + 86_400,
          results: [
            { amount: { value: 30, currency: "eur" }, line_item: "partiel fictif A" },
            { amount: { value: 10, currency: "eur" }, line_item: "partiel fictif B" },
          ],
        },
      ],
      has_more: true,
      next_page: "page_2",
    });
  }) as typeof fetch;
}

function createOpenAiErrorFetch(): typeof fetch {
  return (async () =>
    jsonResponse({ error: { message: "invalid api key" } }, 401)) as unknown as typeof fetch;
}

// ---------------------------------------------------------------------------
// HTTP session helpers
// ---------------------------------------------------------------------------

type RecordedResponse = {
  method: string;
  path: string;
  status: number;
  headers: Headers;
  body: string;
};

const recordedResponses: RecordedResponse[] = [];

class CookieJar {
  private cookies = new Map<string, string>();

  ingest(response: Response): void {
    const list =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [response.headers.get("set-cookie") ?? ""];

    for (const raw of list) {
      if (!raw) continue;
      const pair = raw.split(";")[0] ?? "";
      const index = pair.indexOf("=");
      if (index <= 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1);
      if (value === "" || /max-age=0/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  hasSession(): boolean {
    return [...this.cookies.keys()].some((name) => name.includes("session-token"));
  }

  sessionCookieNames(): string[] {
    return [...this.cookies.keys()].filter((name) => name.includes("session-token"));
  }
}

async function httpRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; cookie?: string; body?: string } = {},
): Promise<{ response: Response; body: string }> {
  const method = options.method ?? "GET";
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    redirect: "manual",
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    body: options.body,
  });
  const body = await response.text();
  recordedResponses.push({ method, path, status: response.status, headers: response.headers, body });
  return { response, body };
}

async function signIn(baseUrl: string, email: string, password: string): Promise<CookieJar> {
  const jar = new CookieJar();
  const csrfResponse = await fetch(`${baseUrl}/api/auth/csrf`, {
    headers: { cookie: jar.header() },
  });
  jar.ingest(csrfResponse);
  expectEqual(`csrf status for ${email}`, csrfResponse.status, 200);
  const { csrfToken } = (await csrfResponse.json()) as { csrfToken?: unknown };
  check(typeof csrfToken === "string" && csrfToken.length > 0, `csrf token missing for ${email}`);

  const body = new URLSearchParams({
    csrfToken,
    email,
    password,
    callbackUrl: `${baseUrl}/dashboard`,
  });
  const response = await fetch(`${baseUrl}/api/auth/callback/credentials`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: jar.header(),
    },
    body,
  });
  jar.ingest(response);
  check(
    response.status === 302 || response.status === 303,
    `sign-in for ${email} should redirect`,
    `status ${response.status}`,
  );
  check(jar.hasSession(), `sign-in for ${email} did not set a session cookie`);
  return jar;
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function sessionFor(input: {
  user: { id: string; email: string };
  workspace: { id: string; name: string; kind: WorkspaceKind };
  role: WorkspaceRole;
  modules: readonly ModuleKey[];
}): SessionUser {
  return {
    id: input.user.id,
    email: input.user.email,
    name: null,
    sessionId: "e2e-session",
    workspace: {
      id: input.workspace.id,
      name: input.workspace.name,
      kind: input.workspace.kind,
      role: input.role,
      modules: input.modules,
    },
  };
}

const emptyClientFields = {
  contactName: null,
  email: null,
  notes: "Client fictif (scénario M19-05).",
  legalId: null,
  addressLine1: null,
  addressLine2: null,
  postalCode: null,
  city: null,
  country: null,
  vatNumber: null,
} as const;

// ---------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const prisma = getPrisma();
  const baseUrl = env("E2E_BASE_URL");
  const serverLogPath = env("E2E_SERVER_LOG");
  const ownerEmail = env("SEED_OWNER_EMAIL").trim().toLowerCase();
  const ownerPassword = env("SEED_OWNER_PASSWORD");
  const encryptionKey = env("INTEGRATION_ENCRYPTION_KEY");
  const authSecret = env("AUTH_SECRET");

  step("Fixture: users, workspaces, budget data, projects, invoices and payments");
  const owner = await prisma.user.findUnique({
    where: { email: ownerEmail },
    select: { id: true, email: true },
  });
  check(owner, "seeded owner missing: run npm run db:seed first");
  const workspaceId = `ws-${owner.id}`;
  const workspaceA = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true, name: true, kind: true, modules: { select: { moduleKey: true, enabled: true } } },
  });
  check(workspaceA, "owner personal workspace missing");
  const modulesA: ModuleKey[] = workspaceA.modules
    .filter((module) => module.enabled)
    .map((module) => module.moduleKey as ModuleKey)
    .filter((key) =>
      ["budget", "development", "ai-costs", "micro-business"].includes(key),
    );
  for (const required of ["budget", "development", "ai-costs", "micro-business"] as const) {
    check(modulesA.includes(required), `module ${required} must be active in the seeded workspace`);
  }

  const memberPasswordHash = await hashPassword(SECRETS.memberPassword);
  const viewerPasswordHash = await hashPassword(SECRETS.viewerPassword);
  const otherPasswordHash = await hashPassword(SECRETS.otherPassword);

  const member = await prisma.user.create({
    data: { email: MEMBER_EMAIL, name: "Membre fictif", passwordHash: memberPasswordHash },
    select: { id: true, email: true },
  });
  await prisma.workspaceMember.create({
    data: { workspaceId, userId: member.id, role: "MEMBER" },
  });

  const viewer = await prisma.user.create({
    data: { email: VIEWER_EMAIL, name: "Lecteur fictif", passwordHash: viewerPasswordHash },
    select: { id: true, email: true },
  });
  await prisma.workspaceMember.create({
    data: { workspaceId, userId: viewer.id, role: "VIEWER" },
  });

  const workspaceB = await prisma.workspace.create({
    data: { id: OTHER_WORKSPACE_ID, name: "Espace fictif B", kind: "COMPANY" },
    select: { id: true, name: true, kind: true },
  });
  await prisma.workspaceModule.createMany({
    data: [
      { workspaceId: workspaceB.id, moduleKey: "budget" },
      // The failed provider-sync case below needs the development module available.
      { workspaceId: workspaceB.id, moduleKey: "development" },
    ],
  });
  const other = await prisma.user.create({
    data: { email: OTHER_EMAIL, name: "Autre fictif", passwordHash: otherPasswordHash },
    select: { id: true, email: true },
  });
  await prisma.workspaceMember.create({
    data: { workspaceId: workspaceB.id, userId: other.id, role: "OWNER" },
  });

  // Budget data in workspace A: shared account, private vs shared transactions.
  const accountA = await createAccount({
    workspaceId,
    userId: owner.id,
    scope: "SHARED",
    name: "Compte PME fictif",
    type: "CHECKING",
    currency: "EUR",
    lowBalanceThreshold: null,
  });
  const categoryA = await createCategory({
    workspaceId,
    name: "Outils fictifs",
    kind: "EXPENSE",
  });
  await createTransaction({
    workspaceId,
    userId: owner.id,
    scope: "SHARED",
    accountId: accountA.id,
    categoryId: null,
    type: "EXPENSE",
    label: "Fictif — loyer bureau",
    amount: new Decimal("-300.00"),
    currency: "EUR",
    operationDate: parseDateOnly("2026-12-08"),
    notes: "partagé fictif",
  });
  await createTransaction({
    workspaceId,
    userId: owner.id,
    scope: "PRIVATE",
    accountId: accountA.id,
    categoryId: categoryA.id,
    type: "EXPENSE",
    label: "Fictif — abonnement outil",
    amount: new Decimal("-45.60"),
    currency: "EUR",
    operationDate: parseDateOnly("2026-12-05"),
    notes: "privé fictif",
  });

  // Budget data in workspace B (isolation + export check).
  const accountB = await createAccount({
    workspaceId: workspaceB.id,
    userId: other.id,
    scope: "PRIVATE",
    name: "Compte fictif B",
    type: "CHECKING",
    currency: "EUR",
    lowBalanceThreshold: null,
  });
  await createTransaction({
    workspaceId: workspaceB.id,
    userId: other.id,
    scope: "PRIVATE",
    accountId: accountB.id,
    categoryId: null,
    type: "EXPENSE",
    label: "Fictif B — opération",
    amount: new Decimal("-77.70"),
    currency: "EUR",
    operationDate: parseDateOnly("2026-12-09"),
    notes: "espace B",
  });

  // Commercial projects and revenue.
  const clientAlpha = await createClient({ workspaceId, name: "Client Fictif Alpha", ...emptyClientFields });
  const clientBeta = await createClient({ workspaceId, name: "Client Fictif Beta", ...emptyClientFields });
  const projectAlpha = await createProject({
    workspaceId,
    name: "Projet Fictif Alpha",
    billingReference: "E2E-ALPHA",
    clientId: clientAlpha.id,
    billingModel: "FIXED_PRICE",
    status: "ACTIVE",
    currency: "EUR",
    startDate: MONTH_START,
    endDate: null,
    notes: "Projet fictif du scénario M19-05.",
  });
  check(projectAlpha, "Project Fictif Alpha could not be created");
  const projectBeta = await createProject({
    workspaceId,
    name: "Projet Fictif Beta",
    billingReference: "E2E-BETA",
    clientId: clientBeta.id,
    billingModel: "FIXED_PRICE",
    status: "ACTIVE",
    currency: "EUR",
    startDate: parseDateOnly("2026-12-02"),
    endDate: null,
    notes: "Deuxième projet fictif (répartition des frais généraux).",
  });
  check(projectBeta, "Project Fictif Beta could not be created");

  const invoiceAlpha = await createRevenueDocument({
    workspaceId,
    projectId: projectAlpha.id,
    clientId: clientAlpha.id,
    creditNoteForId: null,
    kind: "INVOICE",
    currency: "EUR",
    amount: new Decimal("5000.00"),
    issuedOn: parseDateOnly("2026-12-05"),
    dueOn: parseDateOnly("2027-01-15"),
    recognizedOn: null,
    recognizedAmount: null,
    notes: "Facture fictive Alpha",
  });
  await createRevenueMovement({
    type: "PAYMENT",
    workspaceId,
    documentId: invoiceAlpha.id,
    amount: new Decimal("3000.00"),
    date: parseDateOnly("2026-12-12"),
    notes: "Acompte fictif",
  });
  const invoiceBeta = await createRevenueDocument({
    workspaceId,
    projectId: projectBeta.id,
    clientId: clientBeta.id,
    creditNoteForId: null,
    kind: "INVOICE",
    currency: "EUR",
    amount: new Decimal("1000.00"),
    issuedOn: parseDateOnly("2026-12-02"),
    dueOn: parseDateOnly("2026-12-31"),
    recognizedOn: null,
    recognizedAmount: null,
    notes: "Facture fictive Beta",
  });
  await createRevenueMovement({
    type: "PAYMENT",
    workspaceId,
    documentId: invoiceBeta.id,
    amount: new Decimal("1000.00"),
    date: parseDateOnly("2026-12-15"),
    notes: "Paiement fictif Beta",
  });

  // Recurring expense for the cash forecast.
  await createBusinessExpense({
    workspaceId,
    label: "Assurance fictive",
    vendor: "Assureur fictif",
    kind: "EXPENSE",
    amount: new Decimal("100.00"),
    currency: "EUR",
    frequency: "MONTHLY",
    startDate: MONTH_START,
    endDate: null,
    notes: "Charge récurrente fictive",
  });

  // Workspace B commercial data (isolation check).
  const clientOther = await createClient({
    workspaceId: workspaceB.id,
    name: "Client Fictif B",
    ...emptyClientFields,
  });
  const projectOther = await createProject({
    workspaceId: workspaceB.id,
    name: "Projet Fictif B",
    billingReference: "E2E-B",
    clientId: clientOther.id,
    billingModel: "FIXED_PRICE",
    status: "ACTIVE",
    currency: "EUR",
    startDate: MONTH_START,
    endDate: null,
    notes: null,
  });
  check(projectOther, "Project Fictif B could not be created");
  await createRevenueDocument({
    workspaceId: workspaceB.id,
    projectId: projectOther.id,
    clientId: clientOther.id,
    creditNoteForId: null,
    kind: "INVOICE",
    currency: "EUR",
    amount: new Decimal("999.99"),
    issuedOn: parseDateOnly("2026-12-06"),
    dueOn: parseDateOnly("2027-01-20"),
    recognizedOn: null,
    recognizedAmount: null,
    notes: "Facture fictive B",
  });

  step("Repository activity and CI cost: real GitHub sync with mocked transport");
  const githubConnection = await upsertConnection({
    workspaceId,
    provider: "GITHUB",
    instanceUrl: "",
    externalOwner: null,
    permissions: ["repo:read"],
    token: SECRETS.githubToken,
  });
  await createProjectMapping(workspaceId, {
    projectId: projectAlpha.id,
    repository: REPOSITORY,
    selector: "REPOSITORY",
    value: "",
  });
  await saveCiMinuteRate(workspaceId, owner.id, githubConnection.id, {
    runnerClass: "UBUNTU",
    kind: "SHARED",
    amountPerMinute: "0.05",
    factor: "1",
    currency: "EUR",
    effectiveFrom: MONTH_START,
  });
  const syncResult = await synchroniseConnection(workspaceId, githubConnection.id, {
    fetchImpl: createGitHubFetch(),
    actorId: owner.id,
  });
  expectEqual("GitHub sync result", syncResult.status, "SYNCHRONISED");
  const ghConnectionAfter = await prisma.integrationConnection.findUnique({
    where: { id: githubConnection.id },
    select: { status: true, lastSyncError: true },
  });
  expectEqual("GitHub connection status", ghConnectionAfter?.status, "CONNECTED");
  const ghRun = await prisma.syncRun.findFirst({
    where: { connectionId: githubConnection.id },
    orderBy: { startedAt: "desc" },
    select: { status: true, errorSummary: true, fetched: true, created: true },
  });
  expectEqual("GitHub sync run status", ghRun?.status, "SUCCESS");
  expectEqual("GitHub sync run error", ghRun?.errorSummary, null);
  check((ghRun?.fetched ?? 0) >= 4, "GitHub sync should have fetched repository, run and jobs");

  const ciEntries = await prisma.costEntry.findMany({
    where: { workspaceId, importKey: { startsWith: "ci-usage:" } },
    select: { id: true, amount: true, projectId: true, currency: true, actuality: true, status: true },
  });
  expectEqual("derived CI cost entry count", ciEntries.length, 1);
  expectDecimal("derived CI cost amount (30 min × 0.05 EUR, Windows job unrated)", ciEntries[0].amount, "1.50");
  expectEqual("derived CI cost project", ciEntries[0].projectId, projectAlpha.id);
  expectEqual("derived CI cost currency", ciEntries[0].currency.trim(), "EUR");
  expectEqual("derived CI cost actuality", ciEntries[0].actuality, "DERIVED");
  expectEqual("derived CI cost status", ciEntries[0].status, "DRAFT");

  step("Labour: canonical time entry + internal rate -> engineering report");
  await upsertInternalCostRate({
    workspaceId,
    year: 2026,
    month: 12,
    hourlyRate: new Decimal("60.00"),
    currency: "EUR",
  });
  const timeIngest = await ingestTimeEntries(workspaceId, [
    {
      connectionId: githubConnection.id,
      provider: "GITHUB",
      externalId: "e2e-time-1",
      repository: REPOSITORY,
      mergeRequestNumber: 1,
      personExternalId: "dev-fictif-1",
      personUserId: owner.id,
      projectId: projectAlpha.id,
      spentOn: parseDateOnly("2026-12-10"),
      durationMinutes: 600,
    },
  ]);
  expectEqual("time entries created", timeIngest.created, 1);
  const engineering = await readEngineeringReport(workspaceId, "2026-12", {
    includeLabour: true,
    includeAgents: false,
  });
  check(engineering.labour, "engineering report should include labour for the owner");
  const labourRow = engineering.labour.rows.find((row) => row.currency === "EUR");
  check(labourRow, "engineering labour row for EUR missing");
  expectEqual("engineering labour minutes", labourRow.minutes, 600);
  expectEqual("engineering labour amount", labourRow.amount.value, formatMoney(money(new Decimal("600.00"), "EUR")));
  expectEqual("engineering unrated minutes", engineering.labour.unratedMinutes, 0);
  const engineeringCi = engineering.currencies.find((row) => row.currency === "EUR")?.ci.value;
  expectEqual("engineering CI amount", engineeringCi, formatMoney(money(new Decimal("1.50"), "EUR")));

  step("AI provider import: mocked OpenAI costs and exact reconciliation");
  const aiImport = await importOpenAiCosts({
    workspaceId,
    actorId: owner.id,
    connectionKey: "openai-e2e",
    request: {
      token: SECRETS.openaiKey,
      instanceUrl: "",
      fetchImpl: createOpenAiFetch(),
      start: MONTH_START,
      end: NEXT_MONTH_START,
      cursor: null,
    },
  });
  expectEqual("AI lines imported", aiImport.linesImported, 2);
  expectEqual("AI import stoppedBy", aiImport.stoppedBy, null);
  expectEqual("AI import nextCursor", aiImport.nextCursor, null);
  expectEqual("AI usage lines (not tracked by OpenAI)", aiImport.usageLinesImported, null);
  expectEqual("AI reconciliation status", aiImport.reconciliation.status, "RECONCILED");
  expectEqual("AI reconciliation currency count", aiImport.reconciliation.currencies.length, 1);
  const aiReconciliation = aiImport.reconciliation.currencies[0];
  expectEqual("AI reconciliation currency", aiReconciliation.currency, "EUR");
  expectEqual("AI reconciliation imported", aiReconciliation.imported, "120");
  expectEqual("AI reconciliation provider", aiReconciliation.provider, "120");
  expectEqual("AI reconciliation difference", aiReconciliation.difference, "0");
  expectEqual("AI reconciliation within tolerance", aiReconciliation.withinTolerance, true);
  const aiLineCount = await prisma.aiCostLine.count({
    where: { workspaceId, connectionKey: "openai-e2e" },
  });
  expectEqual("stored AI provider lines", aiLineCount, 2);

  step("Ledger bookings and allocation: AI, labour, CI and overhead");
  const aiEntry = await createCostEntry(workspaceId, {
    amount: new Decimal("120.00"),
    currency: "EUR",
    actuality: "observed",
    source: {
      kind: "import",
      importId: "openai-e2e",
      rowNumber: 1,
      capturedAt: FIXED_INSTANT,
    },
    periodStart: MONTH_START,
    periodEnd: MONTH_END,
    notes: "Coût IA importé fictif — pont explicite vers le registre.",
    dimensions: { tags: ["ai"] },
  });
  await createCostAllocation(workspaceId, {
    entryId: aiEntry.id,
    amount: new Decimal("90.00"),
    dimensions: { projectId: projectAlpha.id },
  });
  await createCostAllocation(workspaceId, {
    entryId: aiEntry.id,
    amount: new Decimal("30.00"),
    dimensions: { projectId: projectBeta.id },
  });

  const labourEntry = await createCostEntry(workspaceId, {
    amount: new Decimal("600.00"),
    currency: "EUR",
    actuality: "derived",
    source: { kind: "manual", enteredBy: owner.id, capturedAt: FIXED_INSTANT },
    periodStart: MONTH_START,
    periodEnd: MONTH_END,
    notes: "Main-d'œuvre fictive dérivée (600 min × 60 EUR/h).",
    dimensions: { tags: ["labour"] },
  });
  await createCostAllocation(workspaceId, {
    entryId: labourEntry.id,
    amount: new Decimal("600.00"),
    dimensions: { projectId: projectAlpha.id },
  });

  const overheadEntry = await createCostEntry(workspaceId, {
    amount: new Decimal("60.00"),
    currency: "EUR",
    actuality: "observed",
    source: { kind: "manual", enteredBy: owner.id, capturedAt: FIXED_INSTANT },
    periodStart: MONTH_START,
    periodEnd: MONTH_END,
    notes: "Abonnement cloud fictif — frais généraux.",
    dimensions: { tags: ["cloud"] },
  });
  check(overheadEntry.id.length > 0, "overhead entry created");

  step("Profitability v1: exact margins, overhead spread and permissions");
  const period = { from: MONTH_START, to: MONTH_END };
  const ownerSession = sessionFor({
    user: owner,
    workspace: { id: workspaceA.id, name: workspaceA.name, kind: workspaceA.kind as WorkspaceKind },
    role: "OWNER",
    modules: modulesA,
  });
  const profitability = await getProjectProfitability(ownerSession, period);
  expectEqual("profitability rule version", profitability.ruleVersion, "v1");
  expectEqual("profitability project count", profitability.projects.length, 2);
  const alpha = profitability.projects.find((project) => project.projectId === projectAlpha.id);
  const beta = profitability.projects.find((project) => project.projectId === projectBeta.id);
  check(alpha, "Project Fictif Alpha missing from profitability");
  check(beta, "Project Fictif Beta missing from profitability");

  expectEqual("Alpha project name", alpha.projectName, "Projet Fictif Alpha");
  expectDecimal("Alpha revenue", alpha.revenue, "5000.00");
  expectDecimal("Alpha direct cost", alpha.directCost, "691.50");
  expectDecimal("Alpha contribution margin", alpha.contributionMargin, "4308.50");
  expectDecimal("Alpha overhead", alpha.overhead, "50.00");
  expectDecimal("Alpha result", alpha.result, "4258.50");

  expectEqual("Beta project name", beta.projectName, "Projet Fictif Beta");
  expectDecimal("Beta revenue", beta.revenue, "1000.00");
  expectDecimal("Beta direct cost", beta.directCost, "30.00");
  expectDecimal("Beta contribution margin", beta.contributionMargin, "970.00");
  expectDecimal("Beta overhead", beta.overhead, "10.00");
  expectDecimal("Beta result", beta.result, "960.00");

  expectEqual("profitability currency count", profitability.currencies.length, 1);
  const eurTotals = profitability.currencies[0];
  expectEqual("currency total label", eurTotals.currency, "EUR");
  expectDecimal("currency revenue", eurTotals.revenue, "6000.00");
  expectDecimal("currency total cost", eurTotals.totalCost, "781.50");
  expectDecimal("currency direct cost", eurTotals.directCost, "721.50");
  expectDecimal("currency overhead allocated", eurTotals.overheadAllocated, "60.00");
  expectDecimal("currency overhead unallocated", eurTotals.overheadUnallocated, "0.00");
  check(
    !profitability.projects.some((project) => project.projectName === "Projet Fictif B"),
    "workspace B project leaked into workspace A profitability",
  );

  // Permission matrix: only OWNER holds read-internal-rates.
  for (const role of ["ADMIN", "MEMBER", "VIEWER"] as const) {
    const session = sessionFor({
      user: owner,
      workspace: { id: workspaceA.id, name: workspaceA.name, kind: workspaceA.kind as WorkspaceKind },
      role,
      modules: modulesA,
    });
    let refused = false;
    try {
      await getProjectProfitability(session, period);
    } catch (error) {
      refused = error instanceof ProfitabilityForbiddenError;
    }
    check(refused, `profitability must be refused to ${role}`);
  }

  const otherSession = sessionFor({
    user: other,
    workspace: { id: workspaceB.id, name: workspaceB.name, kind: workspaceB.kind as WorkspaceKind },
    role: "OWNER",
    modules: ["budget"],
  });
  const otherProfitability = await getProjectProfitability(otherSession, period);
  expectEqual("workspace B profitability project count", otherProfitability.projects.length, 1);
  expectEqual("workspace B profitability project", otherProfitability.projects[0].projectId, projectOther.id);
  expectDecimal("workspace B revenue", otherProfitability.projects[0].revenue, "999.99");

  step("Cash forecast M16-04: exact BASE/BEST/WORST buckets");
  const forecastData = await loadCashForecastData(workspaceId, {
    asOf: FORECAST_AS_OF,
    timeZone: TIME_ZONE,
  });
  const forecast = computeCashForecast(forecastData, {
    signedTermDays: 30,
    baseDelayDays: 30,
    worstDelayDays: 60,
  });
  expectEqual("forecast unplaced count", forecast.unplaced.length, 0);
  expectEqual("forecast manual receivables flag", forecast.flags.manualReceivables, true);
  expectEqual("forecast signed quotes flag", forecast.flags.signedQuotes, false);
  expectEqual("forecast imported receivables flag", forecast.flags.importedReceivables, false);
  expectEqual("forecast currency count", forecast.currencies.length, 1);
  const eurForecast = forecast.currencies[0];
  expectEqual("forecast currency", eurForecast.currency, "EUR");
  expectEqual("forecast has receivables", eurForecast.hasReceivables, true);
  expectEqual("forecast has expenses", eurForecast.hasExpenses, true);

  const expectedBuckets: Record<
    "BEST" | "BASE" | "WORST",
    Record<"D0_29" | "D30_59" | "D60_89", { constated: string; outflow: string; net: string }>
  > = {
    BEST: {
      D0_29: { constated: "2000.00", outflow: "100.00", net: "1900.00" },
      D30_59: { constated: "0.00", outflow: "100.00", net: "-100.00" },
      D60_89: { constated: "0.00", outflow: "100.00", net: "-100.00" },
    },
    BASE: {
      D0_29: { constated: "0.00", outflow: "100.00", net: "-100.00" },
      D30_59: { constated: "2000.00", outflow: "100.00", net: "1900.00" },
      D60_89: { constated: "0.00", outflow: "100.00", net: "-100.00" },
    },
    WORST: {
      D0_29: { constated: "0.00", outflow: "100.00", net: "-100.00" },
      D30_59: { constated: "0.00", outflow: "100.00", net: "-100.00" },
      D60_89: { constated: "2000.00", outflow: "100.00", net: "1900.00" },
    },
  };
  for (const scenarioKey of ["BEST", "BASE", "WORST"] as const) {
    const scenario = eurForecast.scenarios.find((entry) => entry.scenario === scenarioKey);
    check(scenario, `forecast scenario ${scenarioKey} missing`);
    expectDecimal(`${scenarioKey} total constated inflow`, scenario.total.constatedInflow, "2000.00");
    expectDecimal(`${scenarioKey} total estimated outflow`, scenario.total.estimatedOutflow, "300.00");
    expectDecimal(`${scenarioKey} total net`, scenario.total.net, "1700.00");
    expectEqual(`${scenarioKey} beyond-horizon count`, scenario.total.beyondHorizon.count, 0);
    for (const bucketKey of ["D0_29", "D30_59", "D60_89"] as const) {
      const bucket = scenario.buckets.find((entry) => entry.bucket === bucketKey);
      check(bucket, `${scenarioKey} bucket ${bucketKey} missing`);
      const expected = expectedBuckets[scenarioKey][bucketKey];
      expectDecimal(`${scenarioKey} ${bucketKey} constated inflow`, bucket.constatedInflow, expected.constated);
      expectDecimal(`${scenarioKey} ${bucketKey} estimated outflow`, bucket.estimatedOutflow, expected.outflow);
      expectDecimal(`${scenarioKey} ${bucketKey} net`, bucket.net, expected.net);
    }
  }

  step("Failure cases: partial AI import, provider errors, unrated CI job (no silent zero)");
  const partialImport = await importOpenAiCosts({
    workspaceId,
    actorId: owner.id,
    connectionKey: "openai-e2e-partial",
    request: {
      token: SECRETS.openaiKey,
      instanceUrl: "",
      fetchImpl: createPartialOpenAiFetch(),
      start: MONTH_START,
      end: NEXT_MONTH_START,
      cursor: null,
    },
  });
  expectEqual("partial AI import lines from first page", partialImport.linesImported, 2);
  expectEqual("partial AI import stoppedBy", partialImport.stoppedBy, "RATE_LIMITED");
  check(partialImport.nextCursor !== null, "partial AI import should keep a resumption cursor");
  expectEqual("partial AI import reconciliation status", partialImport.reconciliation.status, "INCOMPLETE");
  const partialLines = await prisma.aiCostLine.count({
    where: { workspaceId, connectionKey: "openai-e2e-partial" },
  });
  expectEqual("partial AI import stored lines", partialLines, 2);

  let errorThrown: unknown = null;
  try {
    await importOpenAiCosts({
      workspaceId,
      actorId: owner.id,
      connectionKey: "openai-e2e-error",
      request: {
        token: SECRETS.openaiKey,
        instanceUrl: "",
        fetchImpl: createOpenAiErrorFetch(),
        start: MONTH_START,
        end: NEXT_MONTH_START,
        cursor: null,
      },
    });
  } catch (error) {
    errorThrown = error;
  }
  check(errorThrown instanceof ProviderError, "AI 401 should throw a ProviderError");
  expectEqual("AI 401 error code", errorThrown.code, "UNAUTHORIZED");
  check(!errorThrown.message.includes(SECRETS.openaiKey), "AI error message leaked the key");
  expectEqual(
    "AI error stored no lines",
    await prisma.aiCostLine.count({ where: { workspaceId, connectionKey: "openai-e2e-error" } }),
    0,
  );
  const aiFailedAudit = await prisma.auditEvent.findFirst({
    where: { workspaceId, action: "integration.sync", outcome: "FAILED", entityId: "openai-e2e-error" },
    orderBy: { createdAt: "desc" },
    select: { metadata: true },
  });
  check(aiFailedAudit, "AI 401 failed audit entry missing");
  expectEqual("AI 401 audit code", (aiFailedAudit.metadata as { error?: string }).error, "UNAUTHORIZED");

  // GitHub 401 in workspace B: failed SyncRun, connection ERROR, no snapshot, safe error.
  const otherConnection = await upsertConnection({
    workspaceId: workspaceB.id,
    provider: "GITHUB",
    instanceUrl: "",
    externalOwner: null,
    permissions: [],
    token: SECRETS.otherGithubToken,
  });
  const failedSync = await synchroniseConnection(workspaceB.id, otherConnection.id, {
    fetchImpl: unauthorizedGitHubFetch(),
    actorId: other.id,
  });
  expectEqual("failed GitHub sync status", failedSync.status, "FAILED");
  if (failedSync.status === "FAILED") {
    expectEqual("failed GitHub sync safe code", failedSync.code, "UNAUTHORIZED (HTTP 401)");
    check(!failedSync.code.includes(SECRETS.otherGithubToken), "failed sync code leaked the token");
  }
  const failedRun = await prisma.syncRun.findFirst({
    where: { connectionId: otherConnection.id },
    select: { status: true, errorSummary: true },
  });
  expectEqual("failed SyncRun status", failedRun?.status, "FAILED");
  expectEqual("failed SyncRun errorSummary", failedRun?.errorSummary, "UNAUTHORIZED (HTTP 401)");
  const failedConnection = await prisma.integrationConnection.findUnique({
    where: { id: otherConnection.id },
    select: { status: true, lastSyncError: true, _count: { select: { snapshots: true } } },
  });
  expectEqual("failed connection status", failedConnection?.status, "ERROR");
  expectEqual("failed connection lastSyncError", failedConnection?.lastSyncError, "UNAUTHORIZED (HTTP 401)");
  expectEqual("failed connection snapshot count", failedConnection?._count.snapshots, 0);
  const ghFailedAudit = await prisma.auditEvent.findFirst({
    where: { workspaceId: workspaceB.id, action: "integration.sync", outcome: "FAILED", entityId: otherConnection.id },
    select: { metadata: true },
  });
  check(ghFailedAudit, "failed GitHub sync audit entry missing");
  expectEqual("failed GitHub audit code", (ghFailedAudit.metadata as { code?: string }).code, "UNAUTHORIZED");

  // No silent zero: the Windows job had no rate, only the Ubuntu cost exists (checked above).
  const windowsCost = await prisma.costEntry.findMany({
    where: { workspaceId, importKey: { contains: "windows" } },
    select: { id: true },
  });
  expectEqual("unrated Windows job created no cost entry", windowsCost.length, 0);

  step("HTTP authentication, exports, roles and scopes");
  const unsignedTransactions = await httpRequest(
    baseUrl,
    "/api/export/transactions?from=2026-12-01&to=2026-12-31",
  );
  expectEqual("signed-out transactions status", unsignedTransactions.response.status, 401);
  expectEqual("signed-out transactions error", JSON.parse(unsignedTransactions.body).error, "authentication_required");
  const unsignedSummary = await httpRequest(baseUrl, "/api/export/summary?month=2026-12&horizon=1");
  expectEqual("signed-out summary status", unsignedSummary.response.status, 401);

  const ownerJar = await signIn(baseUrl, ownerEmail, ownerPassword);
  const memberJar = await signIn(baseUrl, MEMBER_EMAIL, SECRETS.memberPassword);
  const viewerJar = await signIn(baseUrl, VIEWER_EMAIL, SECRETS.viewerPassword);
  const otherJar = await signIn(baseUrl, OTHER_EMAIL, SECRETS.otherPassword);

  // Viewer: authenticated but no export permission (403), no audit entry.
  const viewerTransactions = await httpRequest(
    baseUrl,
    "/api/export/transactions?from=2026-12-01&to=2026-12-31",
    { cookie: viewerJar.header() },
  );
  expectEqual("viewer transactions status", viewerTransactions.response.status, 403);
  expectEqual("viewer transactions error", JSON.parse(viewerTransactions.body).error, "forbidden");
  const viewerSummary = await httpRequest(baseUrl, "/api/export/summary?month=2026-12&horizon=1", {
    cookie: viewerJar.header(),
  });
  expectEqual("viewer summary status", viewerSummary.response.status, 403);
  expectEqual(
    "viewer export audit entries",
    await prisma.auditEvent.count({ where: { workspaceId, actorId: viewer.id, action: { startsWith: "export." } } }),
    0,
  );

  // Transactions CSV, exact bytes (BOM stripped), role scoping and workspace isolation.
  const CSV_HEADER =
    "date_operation,libelle,compte,categorie,type,montant,devise,pointe_le,notes,reference_source";
  const SHARED_ROW = "2026-12-08,Fictif — loyer bureau,Compte PME fictif,,EXPENSE,-300.00,EUR,,partagé fictif,";
  const PRIVATE_ROW = "2026-12-05,Fictif — abonnement outil,Compte PME fictif,Outils fictifs,EXPENSE,-45.60,EUR,,privé fictif,";
  const OTHER_ROW = "2026-12-09,Fictif B — opération,Compte fictif B,,EXPENSE,-77.70,EUR,,espace B,";

  const ownerTransactions = await httpRequest(
    baseUrl,
    "/api/export/transactions?from=2026-12-01&to=2026-12-31",
    { cookie: ownerJar.header() },
  );
  expectEqual("owner transactions status", ownerTransactions.response.status, 200);
  check(
    /no-store/i.test(ownerTransactions.response.headers.get("cache-control") ?? ""),
    "transactions export must be no-store",
  );
  check(
    (ownerTransactions.response.headers.get("content-type") ?? "").includes("text/csv"),
    "transactions export content type",
  );
  expectEqual(
    "owner transactions CSV",
    ownerTransactions.body.replace(/^\uFEFF/, ""),
    [CSV_HEADER, SHARED_ROW, PRIVATE_ROW].join("\r\n"),
  );

  const memberTransactions = await httpRequest(
    baseUrl,
    "/api/export/transactions?from=2026-12-01&to=2026-12-31",
    { cookie: memberJar.header() },
  );
  expectEqual("member transactions status", memberTransactions.response.status, 200);
  expectEqual(
    "member transactions CSV (shared row only)",
    memberTransactions.body.replace(/^\uFEFF/, ""),
    [CSV_HEADER, SHARED_ROW].join("\r\n"),
  );
  check(
    !memberTransactions.body.includes("abonnement outil"),
    "owner private transaction leaked to the member export",
  );

  const otherTransactions = await httpRequest(
    baseUrl,
    "/api/export/transactions?from=2026-12-01&to=2026-12-31",
    { cookie: otherJar.header() },
  );
  expectEqual("workspace B transactions status", otherTransactions.response.status, 200);
  expectEqual(
    "workspace B transactions CSV",
    otherTransactions.body.replace(/^\uFEFF/, ""),
    [CSV_HEADER, OTHER_ROW].join("\r\n"),
  );
  check(!otherTransactions.body.includes("Compte PME fictif"), "workspace A rows leaked into workspace B");

  // Disabled module: real-estate export is 404 in workspace A.
  const propertiesExport = await httpRequest(baseUrl, "/api/export/properties", {
    cookie: ownerJar.header(),
  });
  expectEqual("disabled-module export status", propertiesExport.response.status, 404);
  expectEqual("disabled-module export error", JSON.parse(propertiesExport.body).error, "not_found");

  // Summary Markdown: exact rows and totals; private scoping on member.
  const ownerSummary = await httpRequest(baseUrl, "/api/export/summary?month=2026-12&horizon=1&scope=all", {
    cookie: ownerJar.header(),
  });
  expectEqual("owner summary status", ownerSummary.response.status, 200);
  check(
    /no-store/i.test(ownerSummary.response.headers.get("cache-control") ?? ""),
    "summary export must be no-store",
  );
  const summaryBody = ownerSummary.body;
  expectEqual(
    "summary Alpha project row",
    summaryBody.includes(
      "| Projet Fictif Alpha | Client Fictif Alpha | Forfait | En cours | EUR | 2026-12-01 | — |",
    ),
    true,
  );
  expectEqual(
    "summary Beta project row",
    summaryBody.includes(
      "| Projet Fictif Beta | Client Fictif Beta | Forfait | En cours | EUR | 2026-12-02 | — |",
    ),
    true,
  );
  expectEqual(
    "summary Alpha outstanding invoice row",
    summaryBody.includes(
      "| Client Fictif Alpha | Projet Fictif Alpha | EUR | 5000.00 | 0.00 | 5000.00 | 3000.00 | 2000.00 | 2026-12-05 | 2027-01-15 |",
    ),
    true,
  );
  expectEqual(
    "summary outstanding total line",
    summaryBody.includes("- Reste à encaisser en EUR : 2000.00 EUR."),
    true,
  );
  check(
    !summaryBody.includes("| Projet Fictif Beta | EUR | 1000.00 |"),
    "a fully paid invoice must not appear in the outstanding invoice table",
  );
  // The public instance is stored as an empty URL; the row keeps that honest.
  check(
    /^\| GITHUB \|  \| connecté \| .* \| 1 \| 0 \| 0 \|$/m.test(summaryBody),
    "summary integration row for GitHub missing",
  );

  const memberSummary = await httpRequest(baseUrl, "/api/export/summary?month=2026-12&horizon=1&scope=all", {
    cookie: memberJar.header(),
  });
  expectEqual("member summary status", memberSummary.response.status, 200);
  check(
    memberSummary.body.includes("| Projet Fictif Alpha | Client Fictif Alpha | Forfait | En cours | EUR | 2026-12-01 | — |"),
    "member summary should include shared commercial records",
  );

  // Audit entries: exact metadata, actor and counts; viewer wrote nothing.
  const ownerTransactionsAudit = await prisma.auditEvent.findFirst({
    where: { workspaceId, actorId: owner.id, action: "export.transactions" },
    orderBy: { createdAt: "desc" },
    select: { outcome: true, metadata: true },
  });
  check(ownerTransactionsAudit, "owner transactions export audit missing");
  expectEqual("owner transactions audit outcome", ownerTransactionsAudit.outcome, "SUCCESS");
  expectEqual("owner transactions audit metadata", canonicalJson(ownerTransactionsAudit.metadata), canonicalJson({
    entity: "transactions",
    scope: "range",
    from: "2026-12-01",
    to: "2026-12-31",
    rows: 2,
    truncated: false,
  }));

  const memberTransactionsAudit = await prisma.auditEvent.findFirst({
    where: { workspaceId, actorId: member.id, action: "export.transactions" },
    orderBy: { createdAt: "desc" },
    select: { outcome: true, metadata: true },
  });
  check(memberTransactionsAudit, "member transactions export audit missing");
  expectEqual("member transactions audit rows", (memberTransactionsAudit.metadata as { rows?: number }).rows, 1);

  const ownerSummaryAudit = await prisma.auditEvent.findFirst({
    where: { workspaceId, actorId: owner.id, action: "export.summary" },
    orderBy: { createdAt: "desc" },
    select: { outcome: true, metadata: true },
  });
  check(ownerSummaryAudit, "owner summary audit missing");
  expectEqual("owner summary audit metadata", canonicalJson(ownerSummaryAudit.metadata), canonicalJson({
    entity: "summary",
    scope: "all",
    month: "2026-12",
    horizon: 1,
    sections: 13,
    truncated: false,
  }));

  step("Secrets: responses, audit trail, errors and server logs contain no secret");
  const serverLog = await readFile(serverLogPath, "utf8");
  const auditRows = await prisma.auditEvent.findMany({
    select: { action: true, entityId: true, metadata: true },
  });
  const secrets = [
    SECRETS.githubToken,
    SECRETS.otherGithubToken,
    SECRETS.openaiKey,
    encryptionKey,
    authSecret,
    ownerPassword,
    SECRETS.memberPassword,
    SECRETS.viewerPassword,
    SECRETS.otherPassword,
  ];

  const responseText = recordedResponses
    .map((entry) => `${entry.path}\n${[...entry.headers.entries()].map(([key, value]) => `${key}: ${value}`).join("\n")}\n${entry.body}`)
    .join("\n");
  const auditText = JSON.stringify(auditRows);
  const logText = serverLog;

  for (const [label, text] of [
    ["HTTP responses", responseText],
    ["audit trail", auditText],
    ["server log", logText],
  ] as const) {
    for (const secret of secrets) {
      if (secret.length === 0) continue;
      check(!text.includes(secret), `${label} contain a fictitious secret`);
    }
    check(!/(?:ghp_|glpat-|sk-[A-Za-z0-9])/.test(text), `${label} contain a token-shaped value`);
    check(!text.includes(encryptionKey), `${label} contain the encryption key`);
  }
  check(!JSON.stringify(errorThrown).includes(SECRETS.openaiKey), "provider error contains the key");
  check(!JSON.stringify(failedSync).includes(SECRETS.otherGithubToken), "sync result contains the token");

  console.log(
    "\nProfitability scenario passed: exact margin 4258.50/960.00, exact cash forecast buckets, exports and roles, scope isolation, failure cases and secret hygiene.",
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    // Nothing to close explicitly: the Prisma client is released with the process.
  });
