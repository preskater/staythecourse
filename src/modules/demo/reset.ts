import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { DEMO_WORKSPACE_ID } from "./domain";
import { buildDemoDataset, type DemoDataset } from "./dataset";

/**
 * Rebuilds the reserved demonstration workspace (M19-02).
 *
 * Only the demo account and the reserved workspace are touched: the existing row
 * of `demo-workspace` is deleted (cascade clears every workspace-scoped row and
 * membership it owns) then recreated from the deterministic dataset. A user already
 * belonging to another workspace is refused before anything is written, so the
 * production scope can never be reached through the demo address.
 */

export type DemoResetInput = {
  /** Calendar day (UTC midnight) the relative dates are anchored to. */
  anchor: Date;
  email: string;
  passwordHash: string;
  name: string;
};

export type DemoResetSummary = {
  workspaceId: string;
  email: string;
  clients: number;
  projects: number;
  documents: number;
  payments: number;
  costEntries: number;
  allocations: number;
};

async function replaceDemoWorkspace(
  tx: Prisma.TransactionClient,
  dataset: DemoDataset,
): Promise<void> {
  // Deleting the workspace cascades every workspace-scoped row it owns (verified on
  // PostgreSQL with the Restrict links between documents and projects).
  await tx.workspace.deleteMany({ where: { id: DEMO_WORKSPACE_ID } });

  await tx.workspace.create({ data: dataset.workspace });
  await tx.workspaceModule.createMany({ data: dataset.modules });
  await tx.workspaceOnboarding.create({ data: dataset.onboarding });
  await tx.onboardingStepRecord.createMany({ data: dataset.onboardingSteps });
  await tx.client.createMany({ data: dataset.clients });
  await tx.project.createMany({ data: dataset.projects });
  await tx.revenueDocument.createMany({ data: dataset.documents });
  await tx.revenuePayment.createMany({ data: dataset.payments });
  await tx.costEntry.createMany({ data: dataset.costEntries });
  await tx.costAllocation.createMany({ data: dataset.allocations });
}

export async function resetDemoWorkspace(input: DemoResetInput): Promise<DemoResetSummary> {
  const prisma = getPrisma();
  const email = input.email.trim().toLowerCase();
  const dataset = buildDemoDataset(input.anchor);

  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({
      where: { email },
      select: { id: true, memberships: { select: { workspaceId: true } } },
    });

    if (existing) {
      const foreign = existing.memberships.filter(
        (membership) => membership.workspaceId !== DEMO_WORKSPACE_ID,
      );
      if (foreign.length > 0) {
        throw new Error(
          "Refusing to reset the demo workspace: the demo account already belongs to another workspace.",
        );
      }
    }

    const user = await tx.user.upsert({
      where: { email },
      create: {
        id: "demo-user",
        email,
        name: input.name,
        passwordHash: input.passwordHash,
        createdAt: dataset.timestamp,
        updatedAt: dataset.timestamp,
      },
      update: {
        name: input.name,
        passwordHash: input.passwordHash,
        updatedAt: dataset.timestamp,
      },
      select: { id: true },
    });

    await replaceDemoWorkspace(tx, dataset);

    await tx.workspaceMember.create({
      data: {
        id: "demo-member",
        workspaceId: DEMO_WORKSPACE_ID,
        userId: user.id,
        role: "OWNER",
        createdAt: dataset.timestamp,
      },
    });

    return {
      workspaceId: DEMO_WORKSPACE_ID,
      email,
      clients: dataset.clients.length,
      projects: dataset.projects.length,
      documents: dataset.documents.length,
      payments: dataset.payments.length,
      costEntries: dataset.costEntries.length,
      allocations: dataset.allocations.length,
    };
  });
}
