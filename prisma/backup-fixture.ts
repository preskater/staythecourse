import "dotenv/config";
import { createHash } from "node:crypto";
import { decodeEncryptionKey, decryptSecret, encryptSecret } from "../src/lib/crypto";
import { getPrisma } from "../src/lib/db";
import { DEMO_IDS } from "../src/modules/demo/dataset";
import { DEMO_WORKSPACE_ID, DEMO_WORKSPACE_NAME } from "../src/modules/demo/domain";
import { normaliseEmail } from "../src/modules/identity/repository";

/**
 * Fictitious new-world fixture for the backup and restore drill (M19-04).
 *
 * Usage (on a throwaway database only, after `npm run db:seed` and `npm run demo:reset`):
 *   npx tsx prisma/backup-fixture.ts seed
 *   npx tsx prisma/backup-fixture.ts verify
 *
 * `seed` adds exact private/shared budget rows, a budget recommendation, an agent
 * with version/run/policy/override linked to a demo cost entry, and encrypted-secret
 * metadata (integration, AI, billing, bank) encrypted with INTEGRATION_ENCRYPTION_KEY.
 * `verify` asserts the restored database reproduces every scope, amount and link and
 * that each restored ciphertext decrypts with the same key while a wrong key fails.
 *
 * Fictitious values only: no provider call, no real token. Output is counts and OK
 * messages only — never the key, a plaintext secret or a label.
 */

const FIXED_TIME = new Date("2026-12-19T10:00:00.000Z");
const OPERATION_DATE = new Date("2026-12-15T00:00:00.000Z");
const PERIOD_START = new Date("2026-12-01T00:00:00.000Z");
const PERIOD_END = new Date("2026-12-31T00:00:00.000Z");

const FIXTURE = {
  accountId: "fixture-account-eur",
  categoryId: "fixture-category-expense",
  privateTransactionId: "fixture-tx-private",
  sharedTransactionId: "fixture-tx-shared",
  budgetId: "fixture-budget",
  recommendationId: "fixture-recommendation",
  agentId: "fixture-agent",
  agentVersionId: "fixture-agent-version",
  agentRunId: "fixture-agent-run",
  agentPolicyId: "fixture-agent-policy",
  agentOverrideId: "fixture-agent-override",
  integrationId: "fixture-integration-secret",
  aiConnectionId: "fixture-ai-secret",
  billingConnectionId: "fixture-billing-secret",
  bankConnectionId: "fixture-bank-connection",
} as const;

const SECRET_PLAINTEXTS = {
  integration: "fictitious-integration-token",
  ai: "fictitious-ai-provider-key",
  billing: "fictitious-billing-key",
  bankUser: "fictitious-finapi-username",
  bankPassword: "fictitious-finapi-password",
} as const;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required for the backup fixture.`);
  }
  return value;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Backup fixture verification failed: ${message}`);
  }
}

function agentFingerprint(): string {
  return createHash("sha256").update("fixture-agent-v1").digest("hex");
}

async function seed(): Promise<void> {
  const prisma = getPrisma();
  const email = normaliseEmail(requireEnv("SEED_OWNER_EMAIL"));
  const key = decodeEncryptionKey(requireEnv("INTEGRATION_ENCRYPTION_KEY"));

  const owner = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (!owner) {
    throw new Error("The seeded owner is missing: run `npm run db:seed` first.");
  }
  const personalWorkspaceId = `ws-${owner.id}`;

  const personal = await prisma.workspace.findUnique({
    where: { id: personalWorkspaceId },
    select: { id: true },
  });
  if (!personal) {
    throw new Error("The owner's personal workspace is missing: run `npm run db:seed` first.");
  }
  const demo = await prisma.workspace.findUnique({
    where: { id: DEMO_WORKSPACE_ID },
    select: { id: true },
  });
  if (!demo) {
    throw new Error("The demonstration workspace is missing: run `npm run demo:reset` first.");
  }
  const demoOwner = await prisma.workspaceMember.findFirst({
    where: { workspaceId: DEMO_WORKSPACE_ID, role: "OWNER" },
    select: { userId: true },
  });
  if (!demoOwner) {
    throw new Error("The demonstration workspace has no owner membership.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.account.create({
      data: {
        id: FIXTURE.accountId,
        userId: owner.id,
        workspaceId: personalWorkspaceId,
        scope: "PRIVATE",
        name: "Compte fictif sauvegarde",
        type: "CHECKING",
        currency: "EUR",
      },
    });

    await tx.category.create({
      data: {
        id: FIXTURE.categoryId,
        userId: owner.id,
        workspaceId: personalWorkspaceId,
        name: "Dépense fictive sauvegarde",
        kind: "EXPENSE",
      },
    });

    await tx.transaction.createMany({
      data: [
        {
          id: FIXTURE.privateTransactionId,
          userId: owner.id,
          workspaceId: personalWorkspaceId,
          scope: "PRIVATE",
          accountId: FIXTURE.accountId,
          categoryId: FIXTURE.categoryId,
          type: "EXPENSE",
          label: "Fixture sauvegarde — privée",
          amount: "-123.45",
          currency: "EUR",
          operationDate: OPERATION_DATE,
          createdAt: FIXED_TIME,
          updatedAt: FIXED_TIME,
        },
        {
          id: FIXTURE.sharedTransactionId,
          userId: owner.id,
          workspaceId: personalWorkspaceId,
          scope: "SHARED",
          accountId: FIXTURE.accountId,
          type: "INCOME",
          label: "Fixture sauvegarde — partagée",
          amount: "250.00",
          currency: "EUR",
          operationDate: OPERATION_DATE,
          createdAt: FIXED_TIME,
          updatedAt: FIXED_TIME,
        },
      ],
    });

    await tx.budget.create({
      data: {
        id: FIXTURE.budgetId,
        userId: owner.id,
        workspaceId: personalWorkspaceId,
        scope: "SHARED",
        categoryId: FIXTURE.categoryId,
        year: 2026,
        month: 12,
        currency: "EUR",
        amount: "500.00",
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.budgetRecommendation.create({
      data: {
        id: FIXTURE.recommendationId,
        workspaceId: personalWorkspaceId,
        userId: owner.id,
        categoryId: FIXTURE.categoryId,
        currency: "EUR",
        targetYear: 2026,
        targetMonth: 12,
        formulaVersion: 1,
        proposedAmount: "520.00",
        previousAmount: "500.00",
        status: "APPLIED",
        evidence: { source: "fixture" },
        budgetId: FIXTURE.budgetId,
        createdAt: FIXED_TIME,
        decidedAt: FIXED_TIME,
      },
    });

    await tx.agent.create({
      data: {
        id: FIXTURE.agentId,
        workspaceId: DEMO_WORKSPACE_ID,
        name: "Agent fictif sauvegarde",
        status: "ACTIVE",
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.agentVersion.create({
      data: {
        id: FIXTURE.agentVersionId,
        agentId: FIXTURE.agentId,
        version: 1,
        modelPolicy: {
          primary: { provider: "openai", model: "fixture-model" },
          fallbacks: [],
        },
        tools: ["read"],
        ownerId: demoOwner.userId,
        repositoryScopes: ["fictitious/repo"],
        fingerprint: agentFingerprint(),
        createdAt: FIXED_TIME,
      },
    });

    await tx.agentRun.create({
      data: {
        id: FIXTURE.agentRunId,
        workspaceId: DEMO_WORKSPACE_ID,
        agentVersionId: FIXTURE.agentVersionId,
        externalRef: "fixture-run-1",
        result: "SUCCEEDED",
        taskType: "IMPLEMENTATION",
        outcome: "ACCEPTED",
        classificationSource: "ADAPTER",
        inputTokens: 1200,
        outputTokens: 800,
        startedAt: FIXED_TIME,
        endedAt: new Date(FIXED_TIME.getTime() + 60_000),
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.agentPolicy.create({
      data: {
        id: FIXTURE.agentPolicyId,
        workspaceId: DEMO_WORKSPACE_ID,
        agentId: FIXTURE.agentId,
        allowedModels: [{ provider: "openai", model: "fixture-model" }],
        thresholdPercent: "80.00",
        overrunMarginPercent: "10.00",
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.agentPolicyOverride.create({
      data: {
        id: FIXTURE.agentOverrideId,
        workspaceId: DEMO_WORKSPACE_ID,
        agentId: FIXTURE.agentId,
        kind: "CEILING",
        reason: "Fixture de sauvegarde (fictif).",
        actorId: demoOwner.userId,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        createdAt: FIXED_TIME,
      },
    });

    await tx.agentRunCost.create({
      data: {
        runId: FIXTURE.agentRunId,
        costEntryId: DEMO_IDS.costs.profitableAi,
      },
    });

    await tx.integrationConnection.create({
      data: {
        id: FIXTURE.integrationId,
        workspaceId: personalWorkspaceId,
        provider: "GITHUB",
        instanceUrl: "",
        externalOwner: "fictitious-org",
        permissions: ["repo:read"],
        status: "CONNECTED",
        lastSyncedAt: FIXED_TIME,
        credentialsCiphertext: encryptSecret(SECRET_PLAINTEXTS.integration, key),
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.aiProviderConnection.create({
      data: {
        id: FIXTURE.aiConnectionId,
        workspaceId: personalWorkspaceId,
        provider: "OPENAI",
        instanceUrl: "",
        credentialsCiphertext: encryptSecret(SECRET_PLAINTEXTS.ai, key),
        accountLabel: "Organisation fictive",
        grantedScopes: ["api.usage.read"],
        scopesReported: true,
        status: "VALID",
        lastValidatedAt: FIXED_TIME,
        credentialUpdatedAt: FIXED_TIME,
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.billingConnection.create({
      data: {
        id: FIXTURE.billingConnectionId,
        workspaceId: personalWorkspaceId,
        provider: "STRIPE",
        instanceUrl: "",
        credentialsCiphertext: encryptSecret(SECRET_PLAINTEXTS.billing, key),
        accountLabel: "Compte Stripe fictif",
        grantedScopes: [],
        scopesReported: false,
        live: false,
        status: "VALID",
        lastValidatedAt: FIXED_TIME,
        credentialUpdatedAt: FIXED_TIME,
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.bankConnection.create({
      data: {
        id: FIXTURE.bankConnectionId,
        workspaceId: personalWorkspaceId,
        externalConnectionId: "fictitious-bank-connection-1",
        bankName: "Banque Fictive",
        status: "CONNECTED",
        authorisationExpiresAt: new Date("2027-06-01T00:00:00.000Z"),
        lastSyncedAt: FIXED_TIME,
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.bankIdentity.create({
      data: {
        connectionId: FIXTURE.bankConnectionId,
        usernameCiphertext: encryptSecret(SECRET_PLAINTEXTS.bankUser, key),
        passwordCiphertext: encryptSecret(SECRET_PLAINTEXTS.bankPassword, key),
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });

    await tx.workspaceEntitlement.upsert({
      where: { workspaceId: personalWorkspaceId },
      create: {
        workspaceId: personalWorkspaceId,
        planKey: "restricted",
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      update: {},
    });
  });

  console.log(
    "Backup fixture seeded: 2 transactions (private/shared), 1 budget, 1 recommendation, 5 agent rows, 4 encrypted-secret metadata rows (fictitious values only).",
  );
}

function assertCiphertext(
  label: string,
  ciphertext: string | null | undefined,
  expected: string,
  key: Buffer,
  wrongKey: Buffer,
): void {
  assert(ciphertext !== null && ciphertext !== undefined && ciphertext.length > 0, `${label} ciphertext missing`);
  assert(!ciphertext.includes(expected), `${label} ciphertext contains the plaintext`);
  assert(decryptSecret(ciphertext, key) === expected, `${label} does not decrypt with the environment key`);

  let failedWithWrongKey = false;
  try {
    decryptSecret(ciphertext, wrongKey);
  } catch {
    failedWithWrongKey = true;
  }
  assert(failedWithWrongKey, `${label} decrypted with a wrong key`);
}

async function verify(): Promise<void> {
  const prisma = getPrisma();
  const email = normaliseEmail(requireEnv("SEED_OWNER_EMAIL"));
  const key = decodeEncryptionKey(requireEnv("INTEGRATION_ENCRYPTION_KEY"));
  const wrongKey = Buffer.from(key);
  wrongKey[0] ^= 0xff;

  const owner = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  assert(owner, "seeded owner missing");
  const personalWorkspaceId = `ws-${owner.id}`;

  // Workspaces, memberships and scope isolation.
  const personalMember = await prisma.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId: personalWorkspaceId, userId: owner.id } },
    select: { role: true },
  });
  assert(personalMember?.role === "OWNER", "personal membership missing");
  const personalMembers = await prisma.workspaceMember.count({ where: { workspaceId: personalWorkspaceId } });
  assert(personalMembers === 1, "personal workspace has an unexpected member");
  const entitlement = await prisma.workspaceEntitlement.findUnique({
    where: { workspaceId: personalWorkspaceId },
    select: { planKey: true },
  });
  assert(entitlement?.planKey === "restricted", "workspace entitlement plan differs");

  const demoWorkspace = await prisma.workspace.findUnique({
    where: { id: DEMO_WORKSPACE_ID },
    select: { name: true, members: { select: { userId: true, role: true } } },
  });
  assert(demoWorkspace?.name === DEMO_WORKSPACE_NAME, "demo workspace missing or renamed");
  assert(
    demoWorkspace.members.length === 1 &&
      demoWorkspace.members[0].role === "OWNER" &&
      demoWorkspace.members[0].userId !== owner.id,
    "demo workspace membership is not isolated",
  );

  const privateTx = await prisma.transaction.findUnique({
    where: { id: FIXTURE.privateTransactionId },
    select: { workspaceId: true, scope: true, amount: true, type: true, currency: true },
  });
  assert(
    privateTx?.workspaceId === personalWorkspaceId &&
      privateTx.scope === "PRIVATE" &&
      privateTx.type === "EXPENSE" &&
      privateTx.currency === "EUR" &&
      privateTx.amount.toFixed(2) === "-123.45",
    "private transaction amount or scope differs",
  );
  const sharedTx = await prisma.transaction.findUnique({
    where: { id: FIXTURE.sharedTransactionId },
    select: { workspaceId: true, scope: true, amount: true, type: true, currency: true },
  });
  assert(
    sharedTx?.workspaceId === personalWorkspaceId &&
      sharedTx.scope === "SHARED" &&
      sharedTx.type === "INCOME" &&
      sharedTx.currency === "EUR" &&
      sharedTx.amount.toFixed(2) === "250.00",
    "shared transaction amount or scope differs",
  );
  assert(
    (await prisma.transaction.count({ where: { workspaceId: DEMO_WORKSPACE_ID } })) === 0,
    "personal fixture leaked into the demo workspace",
  );

  const budget = await prisma.budget.findUnique({
    where: { id: FIXTURE.budgetId },
    select: { workspaceId: true, year: true, month: true, amount: true, scope: true },
  });
  assert(
    budget?.workspaceId === personalWorkspaceId &&
      budget.year === 2026 &&
      budget.month === 12 &&
      budget.scope === "SHARED" &&
      budget.amount.toFixed(2) === "500.00",
    "budget amount or scope differs",
  );

  const recommendation = await prisma.budgetRecommendation.findUnique({
    where: { id: FIXTURE.recommendationId },
    select: {
      workspaceId: true,
      status: true,
      proposedAmount: true,
      previousAmount: true,
      budgetId: true,
    },
  });
  assert(
    recommendation?.workspaceId === personalWorkspaceId &&
      recommendation.status === "APPLIED" &&
      recommendation.budgetId === FIXTURE.budgetId &&
      recommendation.proposedAmount.toFixed(2) === "520.00" &&
      recommendation.previousAmount?.toFixed(2) === "500.00",
    "budget recommendation differs",
  );

  // Demonstration profitability data.
  assert((await prisma.client.count({ where: { workspaceId: DEMO_WORKSPACE_ID } })) === 2, "demo clients differ");
  assert((await prisma.project.count({ where: { workspaceId: DEMO_WORKSPACE_ID } })) === 3, "demo projects differ");
  assert(
    (await prisma.project.count({ where: { workspaceId: personalWorkspaceId } })) === 0,
    "demo project leaked into the personal workspace",
  );

  const documents = await prisma.revenueDocument.findMany({
    where: { workspaceId: DEMO_WORKSPACE_ID },
    select: { id: true, amount: true },
  });
  const documentAmounts = Object.fromEntries(
    documents.map((document) => [document.id, document.amount.toFixed(2)]),
  );
  assert(
    documents.length === 3 &&
      documentAmounts[DEMO_IDS.documents.profitable] === "4800.00" &&
      documentAmounts[DEMO_IDS.documents.atRisk] === "2000.00" &&
      documentAmounts[DEMO_IDS.documents.incomplete] === "1500.00",
    "demo revenue documents differ",
  );
  const payments = await prisma.revenuePayment.findMany({
    where: { workspaceId: DEMO_WORKSPACE_ID },
    select: { amount: true },
  });
  assert(payments.length === 1 && payments[0].amount.toFixed(2) === "4800.00", "demo payment differs");

  assert(
    (await prisma.costEntry.count({ where: { workspaceId: DEMO_WORKSPACE_ID } })) === 9,
    "demo cost entries differ",
  );
  const costSum = await prisma.costEntry.aggregate({
    where: { workspaceId: DEMO_WORKSPACE_ID },
    _sum: { amount: true },
  });
  assert(costSum._sum.amount?.toFixed(2) === "6800.00", "demo cost total differs");

  assert(
    (await prisma.costAllocation.count({ where: { entry: { workspaceId: DEMO_WORKSPACE_ID } } })) === 8,
    "demo allocations differ",
  );
  const allocationSum = await prisma.costAllocation.aggregate({
    where: { entry: { workspaceId: DEMO_WORKSPACE_ID } },
    _sum: { amount: true },
  });
  assert(allocationSum._sum.amount?.toFixed(2) === "5500.00", "demo allocation total differs");

  const onboarding = await prisma.workspaceOnboarding.findUnique({
    where: { workspaceId: DEMO_WORKSPACE_ID },
    select: { steps: { select: { status: true } } },
  });
  assert(
    onboarding?.steps.length === 5 && onboarding.steps.every((step) => step.status === "SKIPPED"),
    "demo onboarding state differs",
  );

  // Agent registry, run link and guardrails.
  const agent = await prisma.agent.findUnique({
    where: { id: FIXTURE.agentId },
    select: {
      workspaceId: true,
      versions: {
        select: {
          version: true,
          fingerprint: true,
          runs: {
            select: {
              externalRef: true,
              outcome: true,
              costs: { select: { costEntryId: true } },
            },
          },
        },
      },
      policy: { select: { thresholdPercent: true } },
      policyOverrides: { select: { kind: true, actorId: true } },
    },
  });
  const runs = agent?.versions.flatMap((version) => version.runs) ?? [];
  assert(
    agent?.workspaceId === DEMO_WORKSPACE_ID &&
      agent.versions.length === 1 &&
      agent.versions[0].version === 1 &&
      agent.versions[0].fingerprint === agentFingerprint() &&
      agent.policy?.thresholdPercent?.toFixed(2) === "80.00" &&
      agent.policyOverrides.length === 1 &&
      agent.policyOverrides[0].kind === "CEILING" &&
      runs.length === 1 &&
      runs[0].externalRef === "fixture-run-1" &&
      runs[0].outcome === "ACCEPTED" &&
      runs[0].costs.some((cost) => cost.costEntryId === DEMO_IDS.costs.profitableAi),
    "agent rows or run link differ",
  );

  // Encrypted-secret metadata: same key works, wrong key fails.
  const integration = await prisma.integrationConnection.findUnique({
    where: { id: FIXTURE.integrationId },
    select: { workspaceId: true, credentialsCiphertext: true },
  });
  assert(integration?.workspaceId === personalWorkspaceId, "integration secret scope differs");
  assertCiphertext("integration", integration.credentialsCiphertext, SECRET_PLAINTEXTS.integration, key, wrongKey);

  const ai = await prisma.aiProviderConnection.findUnique({
    where: { id: FIXTURE.aiConnectionId },
    select: { workspaceId: true, credentialsCiphertext: true },
  });
  assert(ai?.workspaceId === personalWorkspaceId, "AI secret scope differs");
  assertCiphertext("AI provider", ai.credentialsCiphertext, SECRET_PLAINTEXTS.ai, key, wrongKey);

  const billing = await prisma.billingConnection.findUnique({
    where: { id: FIXTURE.billingConnectionId },
    select: { workspaceId: true, credentialsCiphertext: true },
  });
  assert(billing?.workspaceId === personalWorkspaceId, "billing secret scope differs");
  assertCiphertext("billing provider", billing.credentialsCiphertext, SECRET_PLAINTEXTS.billing, key, wrongKey);

  const bank = await prisma.bankIdentity.findUnique({
    where: { connectionId: FIXTURE.bankConnectionId },
    select: {
      usernameCiphertext: true,
      passwordCiphertext: true,
      connection: { select: { workspaceId: true, bankName: true } },
    },
  });
  assert(
    bank?.connection.workspaceId === personalWorkspaceId && bank.connection.bankName === "Banque Fictive",
    "bank connection scope differs",
  );
  assertCiphertext("bank username", bank.usernameCiphertext, SECRET_PLAINTEXTS.bankUser, key, wrongKey);
  assertCiphertext("bank password", bank.passwordCiphertext, SECRET_PLAINTEXTS.bankPassword, key, wrongKey);

  console.log(
    "Backup fixture verify OK: 2 workspaces, 2 memberships, 2 transactions (private/shared), 1 budget, 1 recommendation, 3 projects, 3 invoices, 9 cost entries, 8 allocations, 5 agent rows, 4 encrypted-secret metadata rows (same-key decryption, wrong key refused).",
  );
}

const command = process.argv[2];

if (command === "seed") {
  seed()
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(() => {
      // Nothing to close explicitly: the Prisma client is released with the process.
    });
} else if (command === "verify") {
  verify()
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(() => {
      // Nothing to close explicitly.
    });
} else {
  console.error("Usage: tsx prisma/backup-fixture.ts <seed|verify>");
  process.exitCode = 1;
}
