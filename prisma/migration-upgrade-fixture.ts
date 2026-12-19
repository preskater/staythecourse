import "dotenv/config";
import { getPrisma } from "../src/lib/db";
import { normaliseEmail } from "../src/modules/identity/repository";
import { defaultWorkspaceId } from "../src/modules/identity/workspace";

/**
 * Fictitious pre-M19 fixture for the migration upgrade rehearsal (M19-08).
 *
 * Usage on a throwaway database only:
 *   npx tsx prisma/migration-upgrade-fixture.ts seed    # after baseline migrations + seed
 *   npx tsx prisma/migration-upgrade-fixture.ts verify  # after deploying current migrations
 *
 * `seed` writes only rows whose tables and columns exist before M19, using fixed ids
 * and amounts across budget, real estate, micro-business and agents. `verify` asserts
 * every row and link survived the upgrade unchanged, that the module selection was not
 * rewritten, and that the M19 tables are present and empty (absence of an entitlement
 * row means the default plan). Output is counts and OK messages only.
 *
 * Values are fictitious; never copy real data here.
 */

const FIXED_TIME = new Date("2026-12-18T10:00:00.000Z");
const OPERATION_DATE = new Date("2026-12-10T00:00:00.000Z");
const DUE_DATE = new Date("2026-12-31T00:00:00.000Z");

const IDS = {
  account: "upgrade-account",
  category: "upgrade-category",
  transaction: "upgrade-transaction",
  budget: "upgrade-budget",
  property: "upgrade-property",
  client: "upgrade-client",
  project: "upgrade-project",
  invoice: "upgrade-invoice",
  agent: "upgrade-agent",
} as const;

const EXPECTED_MODULES = ["budget", "development", "real-estate"] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Migration upgrade fixture verification failed: ${message}`);
  }
}

async function ownerAndWorkspace() {
  const email = process.env.SEED_OWNER_EMAIL;
  if (!email) {
    throw new Error("SEED_OWNER_EMAIL is required for the migration upgrade fixture.");
  }
  const prisma = getPrisma();
  const owner = await prisma.user.findUnique({
    where: { email: normaliseEmail(email) },
    select: { id: true },
  });
  if (!owner) {
    throw new Error("The seeded owner is missing: run `npm run db:seed` first.");
  }
  const workspaceId = defaultWorkspaceId(owner.id);
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true },
  });
  if (!workspace) {
    throw new Error("The owner's personal workspace is missing: run `npm run db:seed` first.");
  }
  return { prisma, ownerId: owner.id, workspaceId };
}

async function seed(): Promise<void> {
  const { prisma, ownerId, workspaceId } = await ownerAndWorkspace();

  const existing = await prisma.transaction.findUnique({
    where: { id: IDS.transaction },
    select: { id: true },
  });
  if (existing) {
    throw new Error("The migration upgrade fixture is already seeded on this database.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.account.create({
      data: {
        id: IDS.account,
        userId: ownerId,
        workspaceId,
        scope: "PRIVATE",
        name: "Compte fictif migration",
        type: "CHECKING",
        currency: "EUR",
      },
    });
    await tx.category.create({
      data: {
        id: IDS.category,
        userId: ownerId,
        workspaceId,
        name: "Dépense fictive migration",
        kind: "EXPENSE",
      },
    });
    await tx.transaction.create({
      data: {
        id: IDS.transaction,
        userId: ownerId,
        workspaceId,
        scope: "PRIVATE",
        accountId: IDS.account,
        categoryId: IDS.category,
        type: "EXPENSE",
        label: "Fixture migration — dépense",
        amount: "-42.10",
        currency: "EUR",
        operationDate: OPERATION_DATE,
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    });
    await tx.budget.create({
      data: {
        id: IDS.budget,
        userId: ownerId,
        workspaceId,
        scope: "PRIVATE",
        categoryId: IDS.category,
        year: 2026,
        month: 12,
        currency: "EUR",
        amount: "500.00",
      },
    });
    await tx.property.create({
      data: {
        id: IDS.property,
        userId: ownerId,
        workspaceId,
        name: "Bien fictif migration",
        occupancy: "VACANT",
        currency: "EUR",
        purchaseDate: new Date("2025-01-15T00:00:00.000Z"),
        purchasePrice: "100000.00",
        notes: "Fixture migration",
      },
    });
    await tx.client.create({
      data: {
        id: IDS.client,
        workspaceId,
        name: "Client fictif migration",
        country: "France",
      },
    });
    await tx.project.create({
      data: {
        id: IDS.project,
        workspaceId,
        clientId: IDS.client,
        name: "Projet fictif migration",
        billingModel: "TIME_AND_MATERIALS",
        status: "ACTIVE",
        currency: "EUR",
      },
    });
    await tx.revenueDocument.create({
      data: {
        id: IDS.invoice,
        workspaceId,
        projectId: IDS.project,
        clientId: IDS.client,
        kind: "INVOICE",
        currency: "EUR",
        amount: "1200.00",
        issuedOn: OPERATION_DATE,
        dueOn: DUE_DATE,
      },
    });
    await tx.agent.create({
      data: {
        id: IDS.agent,
        workspaceId,
        name: "Agent fictif migration",
        status: "ACTIVE",
      },
    });
  });

  console.log("Migration upgrade fixture seeded: 9 fictitious rows across baseline tables");
}

async function verify(): Promise<void> {
  const { prisma, ownerId, workspaceId } = await ownerAndWorkspace();

  const [account, category, transaction, budget, property, client, project, invoice, agent] =
    await Promise.all([
      prisma.account.findUnique({ where: { id: IDS.account } }),
      prisma.category.findUnique({ where: { id: IDS.category } }),
      prisma.transaction.findUnique({ where: { id: IDS.transaction } }),
      prisma.budget.findUnique({ where: { id: IDS.budget } }),
      prisma.property.findUnique({ where: { id: IDS.property } }),
      prisma.client.findUnique({ where: { id: IDS.client } }),
      prisma.project.findUnique({ where: { id: IDS.project } }),
      prisma.revenueDocument.findUnique({ where: { id: IDS.invoice } }),
      prisma.agent.findUnique({ where: { id: IDS.agent } }),
    ]);

  assert(account?.workspaceId === workspaceId && account.scope === "PRIVATE", "account lost");
  assert(account?.userId === ownerId && account.currency === "EUR", "account owner/currency changed");
  assert(category?.workspaceId === workspaceId && category.kind === "EXPENSE", "category lost");
  assert(transaction?.workspaceId === workspaceId, "transaction workspace changed");
  assert(transaction?.accountId === IDS.account, "transaction lost its account link");
  assert(transaction?.categoryId === IDS.category, "transaction lost its category link");
  assert(transaction?.scope === "PRIVATE", "transaction scope changed");
  assert(transaction?.amount.toString() === "-42.1", "transaction amount changed");
  assert(transaction?.operationDate.toISOString().startsWith("2026-12-10"), "operation date changed");
  assert(budget?.workspaceId === workspaceId && budget.categoryId === IDS.category, "budget link changed");
  assert(budget?.year === 2026 && budget.month === 12 && budget.amount.toString() === "500", "budget value changed");
  assert(property?.workspaceId === workspaceId && property.occupancy === "VACANT", "property changed");
  assert(property?.purchasePrice?.toString() === "100000", "property price changed");
  assert(client?.workspaceId === workspaceId, "client changed");
  assert(project?.workspaceId === workspaceId && project.clientId === IDS.client, "project client link changed");
  assert(project?.billingModel === "TIME_AND_MATERIALS" && project.currency === "EUR", "project changed");
  assert(invoice?.workspaceId === workspaceId && invoice.projectId === IDS.project, "invoice project link changed");
  assert(invoice?.clientId === IDS.client && invoice.kind === "INVOICE", "invoice client/kind changed");
  assert(invoice?.amount.toString() === "1200" && invoice.currency === "EUR", "invoice amount changed");
  assert(agent?.workspaceId === workspaceId && agent.status === "ACTIVE", "agent changed");

  const modules = await prisma.workspaceModule.findMany({
    where: { workspaceId },
    orderBy: { moduleKey: "asc" },
    select: { moduleKey: true, enabled: true },
  });
  const storedModules = modules.map((row) => row.moduleKey);
  assert(
    storedModules.join(",") === [...EXPECTED_MODULES].join(","),
    `module selection changed: ${storedModules.join(",")}`,
  );
  assert(modules.every((row) => row.enabled), "a selected module was disabled by the upgrade");

  const [entitlements, onboardings] = await Promise.all([
    prisma.workspaceEntitlement.count({ where: { workspaceId } }),
    prisma.workspaceOnboarding.count({ where: { workspaceId } }),
  ]);
  assert(entitlements === 0, "upgrade unexpectedly created an entitlement row");
  assert(onboardings === 0, "upgrade unexpectedly created an onboarding row");

  const migrations = await prisma.$queryRaw<Array<{ failed: bigint }>>`
    SELECT count(*) FILTER (WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL) AS failed
    FROM "_prisma_migrations"
  `;
  assert(Number(migrations[0].failed) === 0, "a migration is unfinished or rolled back");

  console.log(
    "Migration upgrade fixture OK: 9 baseline rows preserved, 3 modules kept; M19 tables present and empty",
  );
}

const command = process.argv[2];
if (command === "seed") {
  seed().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
} else if (command === "verify") {
  verify().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
} else {
  console.error("Usage: tsx prisma/migration-upgrade-fixture.ts seed|verify");
  process.exitCode = 1;
}
