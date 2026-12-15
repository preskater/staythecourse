import "dotenv/config";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPrisma } from "@/lib/db";
import { bookDueRenewals } from "@/modules/ai-costs/subscription.repository";
import {
  deleteAiConnection,
  getAiConnectionDeletionImpact,
} from "@/modules/ai-costs/connections.repository";
import {
  deleteBankConnectionRecord,
  getBankDeletionImpact,
} from "@/modules/bank/repository";
import {
  deleteIntegrationConnection,
  getIntegrationDeletionImpact,
} from "@/modules/integrations/repository";
import {
  pruneCosts,
  pruneFinancialRecords,
} from "@/modules/retention/repository";

/**
 * Real-PostgreSQL checks for the destructive maintenance paths (M18-06/M18-05).
 *
 * Unit tests mock Prisma, so foreign-key cascades, `ON DELETE SET NULL` and the
 * tombstone insert only become visible here. Gated behind `RUN_DATABASE_TESTS=1`:
 * `npm test` stays database-free; `npm run test:db` and CI (after `db:deploy`) run it.
 * Every test creates its own workspace with fictitious data and removes it afterwards.
 */

const describeDb = process.env.RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const workspaceIds: string[] = [];
const userIds: string[] = [];
let prisma: ReturnType<typeof getPrisma>;
let sequence = 0;

async function makeWorkspace(): Promise<{ userId: string; workspaceId: string }> {
  const user = await prisma.user.create({
    data: {
      email: `db-test-${suffix}-${++sequence}@example.test`,
      name: "Test DB fictif",
      passwordHash: "fictitious-hash",
    },
    select: { id: true },
  });
  userIds.push(user.id);

  const workspace = await prisma.workspace.create({
    data: {
      name: `Test DB ${suffix} ${sequence}`,
      kind: "COMPANY",
      members: { create: { userId: user.id, role: "OWNER" } },
    },
    select: { id: true },
  });
  workspaceIds.push(workspace.id);

  return { userId: user.id, workspaceId: workspace.id };
}

describeDb("destructive maintenance against PostgreSQL", () => {
  beforeAll(() => {
    prisma = getPrisma();
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it("purges old financial records safely: keeps property-linked rows, tombstones bank imports and is idempotent", async () => {
    const { userId, workspaceId } = await makeWorkspace();
    const account = await prisma.account.create({
      data: {
        workspaceId,
        userId,
        scope: "SHARED",
        name: "Compte test",
        type: "CHECKING",
        currency: "EUR",
      },
      select: { id: true },
    });
    const category = await prisma.category.create({
      data: { workspaceId, userId, name: "Catégorie test", kind: "EXPENSE" },
      select: { id: true },
    });
    const oldDate = new Date("2020-01-15T00:00:00.000Z");
    const recentDate = new Date("2026-12-01T00:00:00.000Z");
    const transactionData = {
      workspaceId,
      userId,
      scope: "SHARED" as const,
      accountId: account.id,
      categoryId: category.id,
      type: "EXPENSE" as const,
      amount: "-10.00",
      currency: "EUR",
    };
    const oldUnlinked = await prisma.transaction.create({
      data: {
        ...transactionData,
        label: "Ancienne opération bancaire",
        operationDate: oldDate,
        externalRef: "finapi:account-1:operation-1",
      },
      select: { id: true },
    });
    const oldLinked = await prisma.transaction.create({
      data: {
        ...transactionData,
        label: "Opération liée au bien",
        operationDate: oldDate,
        externalRef: "finapi:account-1:operation-linked",
      },
      select: { id: true },
    });
    const recent = await prisma.transaction.create({
      data: {
        ...transactionData,
        label: "Opération récente",
        operationDate: recentDate,
        externalRef: "finapi:account-1:operation-recent",
      },
      select: { id: true },
    });
    const property = await prisma.property.create({
      data: { workspaceId, userId, name: "Bien test", currency: "EUR" },
      select: { id: true },
    });
    const cashflow = await prisma.propertyCashflow.create({
      data: {
        propertyId: property.id,
        transactionId: oldLinked.id,
        kind: "EXPENSE",
        label: "Flux lié",
        currency: "EUR",
      },
      select: { id: true },
    });
    const budget = await prisma.budget.create({
      data: {
        workspaceId,
        userId,
        scope: "SHARED",
        categoryId: category.id,
        year: 2020,
        month: 1,
        amount: "100.00",
        currency: "EUR",
      },
      select: { id: true },
    });

    const cutoff = new Date("2024-01-01T00:00:00.000Z");
    expect(
      await pruneFinancialRecords({ workspaceId, olderThan: cutoff, dryRun: true }),
    ).toBe(2);
    expect(await pruneFinancialRecords({ workspaceId, olderThan: cutoff })).toBe(2);

    const remaining = await prisma.transaction.findMany({
      where: { workspaceId },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    const remainingIds = remaining.map((row) => row.id);
    expect(remainingIds).toContain(oldLinked.id);
    expect(remainingIds).toContain(recent.id);
    expect(remainingIds).not.toContain(oldUnlinked.id);

    const keptCashflow = await prisma.propertyCashflow.findUnique({
      where: { id: cashflow.id },
      select: { transactionId: true, amount: true },
    });
    expect(keptCashflow).toEqual({ transactionId: oldLinked.id, amount: null });

    const tombstones = await prisma.bankIgnoredTransaction.findMany({
      where: { workspaceId },
      select: { externalRef: true, reason: true },
    });
    expect(tombstones).toEqual([
      { externalRef: "finapi:account-1:operation-1", reason: "purged_retention" },
    ]);
    expect(await prisma.budget.findUnique({ where: { id: budget.id } })).toBeNull();

    // A second pass finds nothing; the linked transaction is never eligible.
    expect(await pruneFinancialRecords({ workspaceId, olderThan: cutoff })).toBe(0);
  });

  it("keeps a subscription renewal marker after cost retention so the renewal is not booked again", async () => {
    const { userId, workspaceId } = await makeWorkspace();
    const renewalDate = new Date("2020-01-15T00:00:00.000Z");
    const subscription = await prisma.aiSubscription.create({
      data: {
        workspaceId,
        provider: "openai",
        plan: "Team",
        seats: 1,
        seatPrice: "20.00",
        currency: "EUR",
        frequency: "MONTHLY",
        startDate: renewalDate,
        createdBy: userId,
      },
      select: { id: true },
    });
    const entry = await prisma.costEntry.create({
      data: {
        workspaceId,
        amount: "20.00",
        currency: "EUR",
        actuality: "DERIVED",
        sourceKind: "MANUAL",
        sourceEnteredBy: userId,
        sourceCapturedAt: renewalDate,
        periodStart: renewalDate,
        periodEnd: new Date("2020-02-14T00:00:00.000Z"),
      },
      select: { id: true },
    });
    await prisma.aiSubscriptionRenewal.create({
      data: {
        subscriptionId: subscription.id,
        renewalDate,
        costEntryId: entry.id,
      },
    });

    expect(
      await pruneCosts({
        workspaceId,
        olderThan: new Date("2024-01-01T00:00:00.000Z"),
      }),
    ).toBe(1);
    expect(await prisma.costEntry.findUnique({ where: { id: entry.id } })).toBeNull();

    const marker = await prisma.aiSubscriptionRenewal.findUnique({
      where: {
        subscriptionId_renewalDate: { subscriptionId: subscription.id, renewalDate },
      },
      select: { costEntryId: true },
    });
    expect(marker).toEqual({ costEntryId: null });

    // The marker still suppresses the booking on the next pass.
    expect(await bookDueRenewals(workspaceId, new Date("2020-02-10T00:00:00.000Z"))).toBe(0);
    expect(await prisma.costEntry.count({ where: { workspaceId } })).toBe(0);
  });

  it("cascades integration connection deletion to provider snapshots and caches", async () => {
    const { userId, workspaceId } = await makeWorkspace();
    const now = new Date("2026-12-15T10:00:00.000Z");
    const connection = await prisma.integrationConnection.create({
      data: {
        workspaceId,
        userId,
        provider: "GITHUB",
        instanceUrl: "",
        permissions: [],
        credentialsCiphertext: "fictitious-ciphertext",
        lastSyncedAt: now,
      },
      select: { id: true },
    });
    await prisma.projectSnapshot.create({
      data: {
        connectionId: connection.id,
        provider: "GITHUB",
        externalId: "project-1",
        externalUrl: "https://example.test/project-1",
        name: "Projet fictif",
        fetchedAt: now,
      },
    });
    await prisma.issueSnapshot.create({
      data: {
        connectionId: connection.id,
        provider: "GITHUB",
        externalId: "issue-1",
        kind: "ISSUE",
        repository: "example/repo",
        number: 1,
        title: "Issue fictive",
        url: "https://example.test/issues/1",
        assignees: [],
        commentsCount: 0,
        labels: [],
        openedAt: now,
        activityAt: now,
        fetchedAt: now,
      },
    });
    const pullRequest = await prisma.pullRequestSnapshot.create({
      data: {
        connectionId: connection.id,
        provider: "GITHUB",
        externalId: "pr-1",
        repository: "example/repo",
        number: 2,
        title: "PR fictive",
        url: "https://example.test/pull/2",
        state: "OPEN",
        isDraft: false,
        baseBranch: "main",
        headBranch: "feature",
        commitsCount: 1,
        commentsCount: 0,
        reviewsCount: 0,
        openedAt: now,
        providerUpdatedAt: now,
        fetchedAt: now,
      },
      select: { id: true },
    });
    await prisma.pullRequestFile.create({
      data: {
        pullRequestId: pullRequest.id,
        path: "src/example.ts",
        additions: 3,
        deletions: 1,
        changeType: "MODIFIED",
      },
    });
    await prisma.syncRun.create({
      data: { connectionId: connection.id, status: "SUCCESS", startedAt: now },
    });
    await prisma.providerCacheEntry.create({
      data: {
        connectionId: connection.id,
        kind: "issues",
        repository: "example/repo",
        resource: "v1:resource",
        checkedAt: now,
        changedAt: now,
      },
    });

    const impact = await getIntegrationDeletionImpact(workspaceId, connection.id);
    expect(impact?.deleted).toMatchObject({
      projects: 1,
      issues: 1,
      pullRequests: 1,
      syncRuns: 1,
      cacheEntries: 1,
    });

    expect(
      await deleteIntegrationConnection({
        workspaceId,
        connectionId: connection.id,
      }),
    ).toBe(true);

    expect(
      await prisma.integrationConnection.findUnique({ where: { id: connection.id } }),
    ).toBeNull();
    expect(
      await prisma.projectSnapshot.count({ where: { connectionId: connection.id } }),
    ).toBe(0);
    expect(
      await prisma.issueSnapshot.count({ where: { connectionId: connection.id } }),
    ).toBe(0);
    expect(
      await prisma.pullRequestSnapshot.findUnique({ where: { id: pullRequest.id } }),
    ).toBeNull();
    expect(
      await prisma.pullRequestFile.count({ where: { pullRequestId: pullRequest.id } }),
    ).toBe(0);
    expect(
      await prisma.syncRun.count({ where: { connectionId: connection.id } }),
    ).toBe(0);
    expect(
      await prisma.providerCacheEntry.count({ where: { connectionId: connection.id } }),
    ).toBe(0);
  });

  it("deletes an AI connection while keeping imported cost and usage lines", async () => {
    const { workspaceId } = await makeWorkspace();
    const now = new Date("2026-12-15T10:00:00.000Z");
    const connection = await prisma.aiProviderConnection.create({
      data: {
        workspaceId,
        provider: "OPENAI",
        instanceUrl: "",
        credentialsCiphertext: "fictitious-ciphertext",
        credentialUpdatedAt: now,
      },
      select: { id: true },
    });
    const costLine = await prisma.aiCostLine.create({
      data: {
        workspaceId,
        connectionKey: connection.id,
        provider: "OPENAI",
        externalId: "line-1",
        periodStart: now,
        periodEnd: now,
        amount: "1.5000000000",
        currency: "USD",
        fetchedAt: now,
      },
      select: { id: true },
    });
    const usageLine = await prisma.aiUsageLine.create({
      data: {
        workspaceId,
        connectionKey: connection.id,
        provider: "OPENAI",
        externalId: "usage-1",
        model: "gpt-test",
        periodStart: now,
        periodEnd: now,
        inputTokens: BigInt(10),
        outputTokens: BigInt(5),
        fetchedAt: now,
      },
      select: { id: true },
    });

    const impact = await getAiConnectionDeletionImpact(workspaceId, connection.id);
    expect(impact?.kept).toEqual({ costLines: 1, usageLines: 1 });

    expect(await deleteAiConnection(workspaceId, connection.id)).toBe(true);
    expect(
      await prisma.aiProviderConnection.findUnique({ where: { id: connection.id } }),
    ).toBeNull();
    expect(
      await prisma.aiCostLine.findUnique({ where: { id: costLine.id } }),
    ).not.toBeNull();
    expect(
      await prisma.aiUsageLine.findUnique({ where: { id: usageLine.id } }),
    ).not.toBeNull();
  });

  it("deletes a bank connection with its identity, states and links but keeps accounts and imported transactions", async () => {
    const { userId, workspaceId } = await makeWorkspace();
    const now = new Date("2026-12-15T10:00:00.000Z");
    const account = await prisma.account.create({
      data: {
        workspaceId,
        userId,
        scope: "SHARED",
        name: "Compte bancaire test",
        type: "CHECKING",
        currency: "EUR",
      },
      select: { id: true },
    });
    const connection = await prisma.bankConnection.create({
      data: {
        workspaceId,
        bankName: "Banque fictive",
        externalConnectionId: `ext-${suffix}`,
        status: "CONNECTED",
        lastSyncedAt: now,
      },
      select: { id: true },
    });
    await prisma.bankIdentity.create({
      data: {
        connectionId: connection.id,
        usernameCiphertext: "fictitious-user-ciphertext",
        passwordCiphertext: "fictitious-password-ciphertext",
      },
    });
    const state = await prisma.bankAuthorizationState.create({
      data: {
        id: `state-${suffix}`,
        workspaceId,
        userId,
        sessionId: "session-test",
        connectionId: connection.id,
        action: "CONNECT",
        webFormId: "form-test",
        expiresAt: now,
      },
      select: { id: true },
    });
    const link = await prisma.bankAccountLink.create({
      data: {
        connectionId: connection.id,
        accountId: account.id,
        externalAccountId: "external-account-1",
        maskedIban: "****1234",
        currency: "EUR",
      },
      select: { id: true },
    });
    const imported = await prisma.transaction.create({
      data: {
        workspaceId,
        userId,
        scope: "SHARED",
        accountId: account.id,
        type: "EXPENSE",
        label: "Achat importé",
        amount: "-12.34",
        currency: "EUR",
        operationDate: new Date("2026-12-14T00:00:00.000Z"),
        externalRef: "finapi:external-account-1:tx-1",
      },
      select: { id: true },
    });

    const impact = await getBankDeletionImpact(workspaceId, connection.id);
    expect(impact).toMatchObject({
      deleted: { connection: 1, accountLinks: 1, authorizationStates: 1, identity: 1 },
      kept: { linkedAccounts: 1, importedTransactions: 1 },
    });

    expect(
      await deleteBankConnectionRecord({ workspaceId, connectionId: connection.id }),
    ).toBe(true);
    expect(
      await prisma.bankConnection.findUnique({ where: { id: connection.id } }),
    ).toBeNull();
    expect(
      await prisma.bankIdentity.findUnique({ where: { connectionId: connection.id } }),
    ).toBeNull();
    expect(
      await prisma.bankAuthorizationState.findUnique({ where: { id: state.id } }),
    ).toBeNull();
    expect(await prisma.bankAccountLink.findUnique({ where: { id: link.id } })).toBeNull();
    expect(await prisma.account.findUnique({ where: { id: account.id } })).not.toBeNull();
    expect(
      await prisma.transaction.findUnique({ where: { id: imported.id } }),
    ).not.toBeNull();
  });
});
