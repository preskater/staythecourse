import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import { buildDemoDataset } from "./dataset";
import { DEMO_MODULE_KEYS, DEMO_WORKSPACE_ID, DEMO_WORKSPACE_NAME } from "./domain";

/**
 * Reset writer tests with a fake Prisma client: what matters is that only the demo
 * account and the reserved workspace are written, that the account cannot already
 * belong anywhere else, and that two resets with the same anchor write the same rows.
 */

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  upsertUser: vi.fn(),
  deleteWorkspace: vi.fn(),
  createWorkspace: vi.fn(),
  createMember: vi.fn(),
  createModules: vi.fn(),
  createOnboarding: vi.fn(),
  createSteps: vi.fn(),
  createClients: vi.fn(),
  createProjects: vi.fn(),
  createDocuments: vi.fn(),
  createPayments: vi.fn(),
  createEntries: vi.fn(),
  createAllocations: vi.fn(),
  transaction: vi.fn(),
}));

const tx = {
  user: { findUnique: mocks.findUser, upsert: mocks.upsertUser },
  workspace: { deleteMany: mocks.deleteWorkspace, create: mocks.createWorkspace },
  workspaceMember: { create: mocks.createMember },
  workspaceModule: { createMany: mocks.createModules },
  workspaceOnboarding: { create: mocks.createOnboarding },
  onboardingStepRecord: { createMany: mocks.createSteps },
  client: { createMany: mocks.createClients },
  project: { createMany: mocks.createProjects },
  revenueDocument: { createMany: mocks.createDocuments },
  revenuePayment: { createMany: mocks.createPayments },
  costEntry: { createMany: mocks.createEntries },
  costAllocation: { createMany: mocks.createAllocations },
};

const prisma = { $transaction: mocks.transaction };

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const { resetDemoWorkspace } = await import("./reset");

const ANCHOR = parseDateOnly("2026-12-19");
const input = {
  anchor: ANCHOR,
  email: "Demo@Example.Test",
  passwordHash: "$2b$12$fictitious-demo-hash",
  name: "Compte démo",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findUser.mockResolvedValue(null);
  mocks.upsertUser.mockResolvedValue({ id: "demo-user" });
  mocks.deleteWorkspace.mockResolvedValue({ count: 1 });
  mocks.createWorkspace.mockResolvedValue({});
  mocks.createMember.mockResolvedValue({});
  mocks.createOnboarding.mockResolvedValue({});
  for (const mock of [
    mocks.createModules,
    mocks.createSteps,
    mocks.createClients,
    mocks.createProjects,
    mocks.createDocuments,
    mocks.createPayments,
    mocks.createEntries,
    mocks.createAllocations,
  ]) {
    mock.mockResolvedValue({ count: 1 });
  }
  mocks.transaction.mockImplementation(async (work: (client: typeof tx) => Promise<unknown>) =>
    work(tx),
  );
});

describe("resetDemoWorkspace", () => {
  it("rebuilds only the reserved workspace and the demo account", async () => {
    const summary = await resetDemoWorkspace(input);
    const dataset = buildDemoDataset(ANCHOR);

    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.findUser).toHaveBeenCalledWith({
      where: { email: "demo@example.test" },
      select: { id: true, memberships: { select: { workspaceId: true } } },
    });
    expect(mocks.upsertUser).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: "demo@example.test" },
        create: expect.objectContaining({
          id: "demo-user",
          email: "demo@example.test",
          name: "Compte démo",
          passwordHash: input.passwordHash,
        }),
        update: expect.objectContaining({
          name: "Compte démo",
          passwordHash: input.passwordHash,
        }),
      }),
    );
    expect(mocks.deleteWorkspace).toHaveBeenCalledWith({ where: { id: DEMO_WORKSPACE_ID } });
    expect(mocks.createWorkspace).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: DEMO_WORKSPACE_ID,
        name: DEMO_WORKSPACE_NAME,
        kind: "COMPANY",
      }),
    });
    expect(mocks.createMember).toHaveBeenCalledWith({
      data: {
        id: "demo-member",
        workspaceId: DEMO_WORKSPACE_ID,
        userId: "demo-user",
        role: "OWNER",
        createdAt: dataset.timestamp,
      },
    });
    expect(mocks.createModules).toHaveBeenCalledWith({ data: dataset.modules });
    expect(
      dataset.modules.every(
        (row) => row.workspaceId === DEMO_WORKSPACE_ID && row.enabled === true,
      ),
    ).toBe(true);
    expect(dataset.modules.map((row) => row.moduleKey)).toEqual([...DEMO_MODULE_KEYS]);
    expect(mocks.createOnboarding).toHaveBeenCalledWith({ data: dataset.onboarding });
    expect(mocks.createSteps).toHaveBeenCalledWith({ data: dataset.onboardingSteps });
    expect(mocks.createClients).toHaveBeenCalledWith({ data: dataset.clients });
    expect(mocks.createProjects).toHaveBeenCalledWith({ data: dataset.projects });
    expect(mocks.createDocuments).toHaveBeenCalledWith({ data: dataset.documents });
    expect(mocks.createPayments).toHaveBeenCalledWith({ data: dataset.payments });
    expect(mocks.createEntries).toHaveBeenCalledWith({ data: dataset.costEntries });
    expect(mocks.createAllocations).toHaveBeenCalledWith({ data: dataset.allocations });

    expect(summary).toEqual({
      workspaceId: DEMO_WORKSPACE_ID,
      email: "demo@example.test",
      clients: 2,
      projects: 3,
      documents: 3,
      payments: 1,
      costEntries: 9,
      allocations: 8,
    });

    // No production scope appears in any written payload.
    const written = JSON.stringify(
      [
        mocks.upsertUser,
        mocks.createWorkspace,
        mocks.createMember,
        mocks.createModules,
        mocks.createSteps,
        mocks.createClients,
        mocks.createProjects,
        mocks.createDocuments,
        mocks.createPayments,
        mocks.createEntries,
        mocks.createAllocations,
      ].flatMap((mock) => mock.mock.calls),
    );
    expect(written).not.toContain("ws-owner");
    expect(written).not.toContain("owner@example.test");
  });

  it("refuses a demo address that already belongs to another workspace, before writing", async () => {
    mocks.findUser.mockResolvedValue({
      id: "real-user",
      memberships: [{ workspaceId: "ws-owner-1" }],
    });

    await expect(resetDemoWorkspace(input)).rejects.toThrow(
      "already belongs to another workspace",
    );

    expect(mocks.upsertUser).not.toHaveBeenCalled();
    expect(mocks.deleteWorkspace).not.toHaveBeenCalled();
    expect(mocks.createWorkspace).not.toHaveBeenCalled();
    expect(mocks.createMember).not.toHaveBeenCalled();
  });

  it("accepts an existing demo account whose only membership is the reserved workspace", async () => {
    mocks.findUser.mockResolvedValue({
      id: "demo-user",
      memberships: [{ workspaceId: DEMO_WORKSPACE_ID }],
    });

    await expect(resetDemoWorkspace(input)).resolves.toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
    });
    expect(mocks.deleteWorkspace).toHaveBeenCalledWith({ where: { id: DEMO_WORKSPACE_ID } });
  });

  it("writes the same payloads on two resets with the same anchor day", async () => {
    await resetDemoWorkspace(input);
    const first = {
      workspace: mocks.createWorkspace.mock.calls[0][0],
      modules: mocks.createModules.mock.calls[0][0],
      onboarding: mocks.createOnboarding.mock.calls[0][0],
      steps: mocks.createSteps.mock.calls[0][0],
      clients: mocks.createClients.mock.calls[0][0],
      projects: mocks.createProjects.mock.calls[0][0],
      documents: mocks.createDocuments.mock.calls[0][0],
      payments: mocks.createPayments.mock.calls[0][0],
      entries: mocks.createEntries.mock.calls[0][0],
      allocations: mocks.createAllocations.mock.calls[0][0],
    };

    vi.clearAllMocks();
    mocks.findUser.mockResolvedValue(null);
    mocks.upsertUser.mockResolvedValue({ id: "demo-user" });
    mocks.deleteWorkspace.mockResolvedValue({ count: 1 });
    mocks.createWorkspace.mockResolvedValue({});
    mocks.createMember.mockResolvedValue({});
    mocks.createOnboarding.mockResolvedValue({});
    for (const mock of [
      mocks.createModules,
      mocks.createSteps,
      mocks.createClients,
      mocks.createProjects,
      mocks.createDocuments,
      mocks.createPayments,
      mocks.createEntries,
      mocks.createAllocations,
    ]) {
      mock.mockResolvedValue({ count: 1 });
    }
    mocks.transaction.mockImplementation(async (work: (client: typeof tx) => Promise<unknown>) =>
      work(tx),
    );

    await resetDemoWorkspace(input);
    const second = {
      workspace: mocks.createWorkspace.mock.calls[0][0],
      modules: mocks.createModules.mock.calls[0][0],
      onboarding: mocks.createOnboarding.mock.calls[0][0],
      steps: mocks.createSteps.mock.calls[0][0],
      clients: mocks.createClients.mock.calls[0][0],
      projects: mocks.createProjects.mock.calls[0][0],
      documents: mocks.createDocuments.mock.calls[0][0],
      payments: mocks.createPayments.mock.calls[0][0],
      entries: mocks.createEntries.mock.calls[0][0],
      allocations: mocks.createAllocations.mock.calls[0][0],
    };

    expect(second).toEqual(first);
  });
});
