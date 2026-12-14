import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Invoice-to-project matching persistence (M16-03) against fake tables that behave like
 * PostgreSQL for the filters used. No database is reached; every value is fictitious.
 */

type Row = Record<string, unknown> & { id: string };

const tables = {
  project: [] as Row[],
  billingInvoice: [] as Row[],
  billingCustomer: [] as Row[],
  billingInvoiceMatchDecision: [] as Row[],
};
let nextId = 1;

function matchesWhere(row: Row, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    const field = row[key];
    if (value === null) return field === null || field === undefined;
    if (typeof value === "object" && value !== null) {
      const condition = value as { in?: unknown[]; not?: unknown };
      if ("in" in condition) return condition.in!.includes(field);
      if ("not" in condition) {
        return condition.not === null ? field !== null && field !== undefined : field !== condition.not;
      }
    }
    return field === value;
  });
}

const prisma = {
  project: {
    findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
      tables.project.filter((row) => matchesWhere(row, args.where)),
    ),
  },
  billingInvoice: {
    findMany: vi.fn(async (args: { where: Record<string, unknown>; take?: number }) => {
      const rows = tables.billingInvoice.filter((row) => matchesWhere(row, args.where));
      return typeof args.take === "number" ? rows.slice(0, args.take) : rows;
    }),
    findFirst: vi.fn(async (args: { where: Record<string, unknown> }) =>
      tables.billingInvoice.find((row) => matchesWhere(row, args.where)) ?? null,
    ),
    updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = tables.billingInvoice.filter((row) => matchesWhere(row, args.where));
      hit.forEach((row) => Object.assign(row, args.data));
      return { count: hit.length };
    }),
  },
  billingCustomer: {
    findFirst: vi.fn(async (args: { where: Record<string, unknown> }) =>
      tables.billingCustomer.find((row) => matchesWhere(row, args.where)) ?? null,
    ),
    findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
      tables.billingCustomer.filter((row) => matchesWhere(row, args.where)),
    ),
  },
  billingInvoiceMatchDecision: {
    findMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
      const rows = tables.billingInvoiceMatchDecision.filter((row) => matchesWhere(row, args.where));
      return [...rows].sort(
        (left, right) =>
          (right.createdAt as Date).getTime() - (left.createdAt as Date).getTime() ||
          String(right.id).localeCompare(String(left.id)),
      );
    }),
    create: vi.fn(async (args: { data: Row }) => {
      const sequence = nextId++;
      const row = {
        createdAt: new Date(Date.UTC(2026, 9, 10, 10, 0, sequence)),
        ...args.data,
        id: `decision-${sequence}`,
      };
      tables.billingInvoiceMatchDecision.push(row);
      return row;
    }),
    createMany: vi.fn(async (args: { data: Row[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const data of args.data) {
        const duplicate = tables.billingInvoiceMatchDecision.some(
          (row) =>
            row.invoiceId === data.invoiceId &&
            row.decision === data.decision &&
            row.projectId === data.projectId,
        );
        if (duplicate && args.skipDuplicates) continue;
        const sequence = nextId++;
        tables.billingInvoiceMatchDecision.push({
          createdAt: new Date(Date.UTC(2026, 9, 10, 10, 0, sequence)),
          ...data,
          id: `decision-${sequence}`,
        });
        count += 1;
      }
      return { count };
    }),
  },
  $transaction: vi.fn(async (work: ((tx: unknown) => unknown) | Promise<unknown>[]) =>
    Array.isArray(work) ? Promise.all(work) : work(prisma),
  ),
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  applyBillingInvoiceMatches,
  confirmBillingSuggestion,
  dismissBillingSuggestion,
  readBillingReview,
} = await import("./billing-matching.repository");

const WS = "ws-1";
const AT = new Date("2026-10-10T10:00:00Z");

function addProject(overrides: Partial<Row> = {}): Row {
  const row: Row = {
    id: `p-${nextId++}`,
    workspaceId: WS,
    clientId: "c-1",
    name: "Refonte Acme",
    billingReference: null,
    billingModel: "FIXED_PRICE",
    status: "ACTIVE",
    currency: "EUR",
    startDate: new Date("2026-10-01T00:00:00Z"),
    endDate: new Date("2026-10-31T00:00:00Z"),
    notes: null,
    archivedAt: null,
    client: { name: "Studio Lumen" },
    ...overrides,
  };
  tables.project.push(row);
  return row;
}

function addInvoice(overrides: Partial<Row> = {}): Row {
  const row: Row = {
    id: `inv-${nextId++}`,
    workspaceId: WS,
    connectionId: "conn-1",
    provider: "STRIPE",
    instanceUrl: "",
    externalId: `in_${nextId}`,
    sourceUrl: null,
    kind: "INVOICE",
    creditNoteForExternalId: null,
    customerExternalId: "cus_1",
    number: "F-1",
    status: "OPEN",
    currency: "EUR",
    total: new Decimal("120.00"),
    tax: null,
    amountPaid: new Decimal("0.00"),
    amountDue: new Decimal("120.00"),
    issuedAt: new Date("2026-10-05T10:00:00Z"),
    dueAt: null,
    metadata: {},
    projectId: null,
    lines: [{ description: "Développement" }],
    createdAt: AT,
    ...overrides,
  };
  tables.billingInvoice.push(row);
  return row;
}

function addCustomer(overrides: Partial<Row> = {}): Row {
  const row: Row = {
    id: `customer-${nextId++}`,
    workspaceId: WS,
    connectionId: "conn-1",
    externalId: "cus_1",
    name: "Studio  Lumen",
    ...overrides,
  };
  tables.billingCustomer.push(row);
  return row;
}

function decisionCalls() {
  return tables.billingInvoiceMatchDecision.map((row) => ({
    invoiceId: row.invoiceId,
    projectId: row.projectId,
    decision: row.decision,
    actorId: row.actorId,
    basis: row.basis,
  }));
}

beforeEach(() => {
  for (const rows of Object.values(tables)) rows.length = 0;
  nextId = 1;
  vi.clearAllMocks();
});

describe("applyBillingInvoiceMatches", () => {
  it("auto-assigns exact metadata matches and credit notes following their parent, once", async () => {
    const acme = addProject({ billingReference: "ACME-1" });
    const other = addProject({ name: "Autre", billingReference: null });
    const archived = addProject({
      name: "Ancien projet",
      billingReference: "OLD-1",
      archivedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const parentAssigned = addInvoice({
      externalId: "in_parent",
      projectId: other.id,
    });
    const metadataInvoice = addInvoice({
      externalId: "in_meta",
      metadata: { project_ref: " ACME-1 " },
    });
    const creditFollowingNewMatch = addInvoice({
      kind: "CREDIT_NOTE",
      externalId: "cn_new",
      creditNoteForExternalId: "in_meta",
    });
    const creditFollowingOldParent = addInvoice({
      kind: "CREDIT_NOTE",
      externalId: "cn_old",
      creditNoteForExternalId: "in_parent",
    });
    const archivedMatch = addInvoice({
      externalId: "in_archived",
      metadata: { project_ref: "OLD-1" },
    });
    const unknownRef = addInvoice({
      externalId: "in_unknown",
      metadata: { project_ref: "NOPE" },
    });

    const first = await applyBillingInvoiceMatches(WS);
    expect(first).toEqual({ metadataMatched: 2, parentMatched: 2 });

    expect(metadataInvoice.projectId).toBe(acme.id);
    expect(archivedMatch.projectId).toBe(archived.id);
    expect(creditFollowingNewMatch.projectId).toBe(acme.id);
    expect(creditFollowingOldParent.projectId).toBe(other.id);
    expect(unknownRef.projectId).toBeNull();
    expect(parentAssigned.projectId).toBe(other.id);

    expect(decisionCalls()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          invoiceId: metadataInvoice.id,
          projectId: acme.id,
          decision: "METADATA_MATCH",
          actorId: null,
          basis: { kind: "metadata", key: "project_ref", value: "ACME-1" },
        }),
        expect.objectContaining({
          invoiceId: creditFollowingNewMatch.id,
          projectId: acme.id,
          decision: "PARENT_INVOICE",
          actorId: null,
          basis: { kind: "parent_invoice", parentExternalId: "in_meta" },
        }),
        expect.objectContaining({
          invoiceId: creditFollowingOldParent.id,
          projectId: other.id,
          decision: "PARENT_INVOICE",
        }),
      ]),
    );

    const decisionsAfterFirst = tables.billingInvoiceMatchDecision.length;
    const second = await applyBillingInvoiceMatches(WS);
    expect(second).toEqual({ metadataMatched: 0, parentMatched: 0 });
    expect(tables.billingInvoiceMatchDecision).toHaveLength(decisionsAfterFirst);
  });

  it("does nothing when nothing is unassigned or no reference matches", async () => {
    addProject({ billingReference: "ACME-1" });
    const unassigned = addInvoice({ metadata: { project_ref: "" } });
    expect(await applyBillingInvoiceMatches(WS)).toEqual({ metadataMatched: 0, parentMatched: 0 });
    expect(unassigned.projectId).toBeNull();
    expect(tables.billingInvoiceMatchDecision).toHaveLength(0);
  });
});

describe("review, confirm and dismiss", () => {
  it("lists unmatched invoices with ranked suggestions, dismisses a candidate and confirms another", async () => {
    const acme = addProject({ billingReference: "ACME-1" });
    const other = addProject({ name: "Refonte Acme 2", billingReference: null });
    addCustomer();
    const unmatched = addInvoice({
      externalId: "in_review",
      metadata: {},
      lines: [{ description: "Développement refonte acme — sprint" }],
      customerExternalId: "cus_1",
    });
    const matchedInvoice = addInvoice({
      externalId: "in_matched",
      metadata: { project_ref: "ACME-1" },
    });
    await applyBillingInvoiceMatches(WS);

    const review = await readBillingReview(WS);
    expect(review.truncated).toBe(false);
    expect(review.matched.map((item) => item.externalId)).toEqual(["in_matched"]);
    expect(review.matched[0]).toMatchObject({
      projectId: acme.id,
      projectName: "Refonte Acme",
      amount: "120",
      customerName: "Studio  Lumen",
      match: { decision: "METADATA_MATCH", label: "Métadonnée project_ref", detail: "project_ref = ACME-1" },
    });

    const item = review.toReview.find((entry) => entry.externalId === "in_review")!;
    expect(item.suggestions.map((suggestion) => suggestion.projectId)).toEqual([acme.id, other.id]);
    expect(item.suggestions[0]).toMatchObject({
      score: 100,
      confidence: "HIGH",
      evidence: [
        { code: "CLIENT_NAME_EXACT", points: 50 },
        { code: "PROJECT_NAME_IN_LINES", points: 30 },
        { code: "CURRENCY_MATCH", points: 10 },
        { code: "PERIOD_MATCH", points: 10 },
      ],
    });

    // Dismissing the first candidate hides it and leaves the invoice in review.
    expect(
      await dismissBillingSuggestion(WS, "user-1", { invoiceId: unmatched.id, projectId: acme.id }),
    ).toEqual({ status: "dismissed" });
    const afterDismiss = await readBillingReview(WS);
    const dismissedItem = afterDismiss.toReview.find((entry) => entry.id === unmatched.id)!;
    expect(dismissedItem.suggestions.map((suggestion) => suggestion.projectId)).toEqual([other.id]);
    expect(dismissedItem.projectId).toBeNull();

    // Confirming the remaining candidate assigns it and records the evidence and actor.
    expect(
      await confirmBillingSuggestion(WS, "user-1", {
        invoiceId: unmatched.id,
        projectId: other.id,
      }),
    ).toEqual({ status: "confirmed" });
    expect(unmatched.projectId).toBe(other.id);

    const confirmDecision = tables.billingInvoiceMatchDecision.find(
      (row) => row.invoiceId === unmatched.id && row.decision === "CONFIRM",
    )!;
    expect(confirmDecision).toMatchObject({ projectId: other.id, actorId: "user-1" });
    expect(confirmDecision.basis).toMatchObject({
      kind: "suggestion",
      confidence: "HIGH",
      score: 70,
    });
    expect(confirmDecision.basis).not.toHaveProperty("projectName");

    const afterConfirm = await readBillingReview(WS);
    expect(afterConfirm.toReview.map((entry) => entry.id)).toEqual([]);
    expect(afterConfirm.matched.find((entry) => entry.id === unmatched.id)).toMatchObject({
      projectId: other.id,
      match: { decision: "CONFIRM", label: "Suggestion confirmée" },
    });

    // A second decision on a matched invoice is refused, not overwritten.
    expect(
      await confirmBillingSuggestion(WS, "user-1", { invoiceId: unmatched.id, projectId: acme.id }),
    ).toEqual({ status: "already_matched" });
    expect(
      await dismissBillingSuggestion(WS, "user-1", { invoiceId: unmatched.id, projectId: acme.id }),
    ).toEqual({ status: "already_matched" });

    // The applied metadata match is untouched by the review flow.
    expect(matchedInvoice.projectId).toBe(acme.id);
  });

  it("rejects unknown invoices, foreign workspaces and projects that are not suggested", async () => {
    const acme = addProject({ billingReference: "ACME-1" });
    const foreignProject = addProject({
      workspaceId: "ws-other",
      name: "Projet étranger",
      billingReference: null,
    });
    addCustomer({ name: "Studio Lumen" });
    const invoice = addInvoice({ customerExternalId: "cus_1", lines: [] });

    expect(
      await confirmBillingSuggestion(WS, "user-1", { invoiceId: "missing", projectId: acme.id }),
    ).toEqual({ status: "not_found" });
    expect(
      await confirmBillingSuggestion("ws-other", "user-1", {
        invoiceId: invoice.id,
        projectId: foreignProject.id,
      }),
    ).toEqual({ status: "not_found" });
    expect(
      await confirmBillingSuggestion(WS, "user-1", {
        invoiceId: invoice.id,
        projectId: foreignProject.id,
      }),
    ).toEqual({ status: "not_suggested" });
    expect(
      await dismissBillingSuggestion(WS, "user-1", {
        invoiceId: invoice.id,
        projectId: "unknown-project",
      }),
    ).toEqual({ status: "not_suggested" });
    expect(invoice.projectId).toBeNull();
    expect(tables.billingInvoiceMatchDecision).toHaveLength(0);
  });

  it("bounded review truncates at the limit and says so", async () => {
    addProject();
    for (let index = 0; index < 301; index += 1) {
      addInvoice({ externalId: `in_${index}`, projectId: "p-other" });
    }
    const review = await readBillingReview(WS);
    expect(review.truncated).toBe(true);
    expect(review.matched).toHaveLength(300);
  });
});
