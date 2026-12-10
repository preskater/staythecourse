import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

let agents: Row[] = [];
let members: Row[] = [];
let policies: Row[] = [];
let overrides: Row[] = [];
let budgets: Row[] = [];

const NOW = new Date("2026-12-10T12:00:00.000Z");

const upsertAiBudgetMock = vi.fn();
const recordAuditMock = vi.fn();

vi.mock("@/modules/ai-costs/repository", () => ({
  upsertAiBudget: (...args: unknown[]) => upsertAiBudgetMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditMock(...args),
}));

const prisma = {
  agent: {
    findFirst: vi.fn(
      async ({ where }: { where: Row }) =>
        agents.find((row) => row.id === where.id && row.workspaceId === where.workspaceId) ?? null,
    ),
  },
  workspaceMember: {
    findFirst: vi.fn(
      async ({ where }: { where: Row }) =>
        members.find((row) => row.workspaceId === where.workspaceId && row.userId === where.userId) ?? null,
    ),
  },
  agentPolicy: {
    upsert: vi.fn(
      async ({ where, create, update }: { where: { agentId: string }; create: Row; update: Row }) => {
        const found = policies.find((row) => row.agentId === where.agentId);
        if (found) {
          Object.assign(found, update, { updatedAt: NOW });
          return found;
        }
        const row = { id: `policy-${policies.length + 1}`, ...create, updatedAt: NOW };
        policies.push(row);
        return row;
      },
    ),
    findFirst: vi.fn(
      async ({ where }: { where: Row }) =>
        policies.find(
          (row) => row.workspaceId === where.workspaceId && row.agentId === where.agentId,
        ) ?? null,
    ),
    findMany: vi.fn(async ({ where }: { where: Row }) =>
      policies.filter((row) => row.workspaceId === where.workspaceId),
    ),
  },
  agentPolicyOverride: {
    create: vi.fn(async ({ data }: { data: Row }) => {
      const row = { id: `override-${overrides.length + 1}`, createdAt: NOW, ...data };
      overrides.push(row);
      return row;
    }),
    findMany: vi.fn(
      async ({ where, take }: { where: Row & { agentId?: string }; take: number }) =>
        overrides
          .filter(
            (row) =>
              row.workspaceId === where.workspaceId &&
              (!where.agentId || row.agentId === where.agentId),
          )
          .sort((left, right) => (right.createdAt as Date).getTime() - (left.createdAt as Date).getTime())
          .slice(0, take),
    ),
  },
  aiBudget: {
    deleteMany: vi.fn(async ({ where }: { where: Row }) => {
      const before = budgets.length;
      budgets = budgets.filter(
        (row) =>
          !(
            row.workspaceId === where.workspaceId &&
            row.dimension === where.dimension &&
            row.dimensionValue === where.dimensionValue
          ),
      );
      return { count: before - budgets.length };
    }),
  },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  clearAgentCeiling,
  getAgentPolicy,
  listAgentBudgetThresholds,
  listAgentPolicyOverrides,
  recordAgentPolicyOverride,
  saveAgentCeiling,
  saveAgentPolicy,
} = await import("./policy.repository");
const { AgentNotFoundError } = await import("./repository");

beforeEach(() => {
  agents = [
    { id: "agent-1", workspaceId: "ws-1" },
    { id: "agent-foreign", workspaceId: "ws-2" },
  ];
  members = [
    { id: "m-1", workspaceId: "ws-1", userId: "user-1" },
    { id: "m-2", workspaceId: "ws-2", userId: "user-2" },
  ];
  policies = [];
  overrides = [];
  budgets = [];
  vi.clearAllMocks();
  upsertAiBudgetMock.mockResolvedValue({ id: "budget-1", created: true });
});

describe("saveAgentPolicy", () => {
  it("creates then replaces the current policy and audits the write", async () => {
    const saved = await saveAgentPolicy("ws-1", "user-1", "agent-1", {
      allowedModels: [{ provider: "OpenAI", model: "gpt-x" }],
      thresholdPercent: "50",
    });

    expect(saved).toMatchObject({ agentId: "agent-1", allowedModels: [{ provider: "openai", model: "gpt-x" }] });
    expect(saved.thresholdPercent?.toFixed(2)).toBe("50.00");
    expect(policies).toHaveLength(1);
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        actorId: "user-1",
        action: "agent.policy_write",
        entityType: "AGENT_POLICY",
        entityId: "agent-1",
      }),
    );

    await saveAgentPolicy("ws-1", "user-1", "agent-1", { thresholdPercent: "80" });
    expect(policies).toHaveLength(1);
    expect((await getAgentPolicy("ws-1", "agent-1"))?.allowedModels).toEqual([]);
  });

  it("refuses an agent outside the workspace and an actor who is not a member", async () => {
    await expect(saveAgentPolicy("ws-2", "user-2", "agent-1", {})).rejects.toBeInstanceOf(AgentNotFoundError);
    await expect(saveAgentPolicy("ws-1", "user-2", "agent-1", {})).rejects.toThrow(/member/);
    expect(policies).toHaveLength(0);
  });
});

describe("agent ceiling", () => {
  it("writes the AiBudget row with the agent dimension and audits it", async () => {
    const saved = await saveAgentCeiling("ws-1", "user-1", "agent-1", { amount: "200", currency: "EUR" });

    expect(saved).toEqual({ id: "budget-1", created: true });
    expect(upsertAiBudgetMock).toHaveBeenCalledWith("ws-1", expect.objectContaining({
      dimension: "agent",
      dimensionValue: "agent-1",
      currency: "EUR",
    }));
    expect((upsertAiBudgetMock.mock.calls[0][1] as { amount: { toFixed: (n: number) => string } }).amount.toFixed(2)).toBe("200.00");
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "agent.ceiling_write", entityId: "agent-1" }),
    );
  });

  it("clears the agent's ceilings and audits the removal", async () => {
    budgets = [
      { workspaceId: "ws-1", dimension: "agent", dimensionValue: "agent-1" },
      { workspaceId: "ws-2", dimension: "agent", dimensionValue: "agent-1" },
      { workspaceId: "ws-1", dimension: "workspace", dimensionValue: "" },
    ];

    expect(await clearAgentCeiling("ws-1", "user-1", "agent-1")).toBe(1);
    expect(prisma.aiBudget.deleteMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", dimension: "agent", dimensionValue: "agent-1" },
    });
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "agent.ceiling_write", metadata: { removed: true } }),
    );
  });
});

describe("agent policy overrides", () => {
  it("records actor and reason, then reads the history newest first", async () => {
    const created = await recordAgentPolicyOverride("ws-1", "user-1", "agent-1", {
      kind: "CEILING",
      reason: "Dépassement validé par le client",
      periodStart: new Date("2026-12-01T00:00:00Z"),
      periodEnd: new Date("2026-12-31T00:00:00Z"),
    });

    expect(created).toMatchObject({
      agentId: "agent-1",
      kind: "CEILING",
      reason: "Dépassement validé par le client",
      actorId: "user-1",
    });
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "agent.override_create",
        entityType: "AGENT_OVERRIDE",
        metadata: { kind: "CEILING", hasPeriod: true },
      }),
    );
    expect(await listAgentPolicyOverrides("ws-1", "agent-1")).toEqual([created]);
    expect(await listAgentPolicyOverrides("ws-2", "agent-1")).toEqual([]);
  });

  it("refuses a foreign agent and a missing actor", async () => {
    await expect(
      recordAgentPolicyOverride("ws-2", "user-2", "agent-1", { kind: "MODEL", reason: "x" }),
    ).rejects.toBeInstanceOf(AgentNotFoundError);
    await expect(
      recordAgentPolicyOverride("ws-1", "user-2", "agent-1", { kind: "MODEL", reason: "x" }),
    ).rejects.toThrow(/member/);
    expect(overrides).toHaveLength(0);
  });
});

describe("listAgentBudgetThresholds", () => {
  it("maps each agent's explicit percentages and keeps nulls as fallback", async () => {
    policies = [
      { workspaceId: "ws-1", agentId: "agent-1", thresholdPercent: "50.00", overrunMarginPercent: null },
      { workspaceId: "ws-1", agentId: "agent-2", thresholdPercent: null, overrunMarginPercent: "10.00" },
      { workspaceId: "ws-2", agentId: "agent-foreign", thresholdPercent: "20.00", overrunMarginPercent: null },
    ];

    const thresholds = await listAgentBudgetThresholds("ws-1");

    expect([...thresholds.keys()]).toEqual(["agent-1", "agent-2"]);
    expect(thresholds.get("agent-1")?.thresholdPercent?.toFixed(2)).toBe("50.00");
    expect(thresholds.get("agent-1")?.overrunMarginPercent).toBeNull();
    expect(thresholds.get("agent-2")?.overrunMarginPercent?.toFixed(2)).toBe("10.00");
  });
});
