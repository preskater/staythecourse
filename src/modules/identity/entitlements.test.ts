import { beforeEach, describe, expect, it, vi } from "vitest";

const findManyMock = vi.fn();

vi.mock("@/lib/db", () => ({
  getPrisma: () => ({ workspaceMember: { findMany: findManyMock } }),
}));

const { listMemberships } = await import("./repository");

function membership(input: {
  planKey?: string | null;
  modules: { moduleKey: string; enabled: boolean }[];
}) {
  return {
    role: "OWNER",
    workspace: {
      id: "ws-1",
      name: "Personnel",
      kind: "PERSONAL",
      modules: input.modules,
      entitlement: input.planKey === undefined || input.planKey === null ? null : { planKey: input.planKey },
    },
  };
}

const technical = [
  { moduleKey: "budget", enabled: true },
  { moduleKey: "real-estate", enabled: true },
  { moduleKey: "development", enabled: true },
  { moduleKey: "ai-costs", enabled: true },
  { moduleKey: "agents", enabled: true },
  { moduleKey: "micro-business", enabled: true },
  { moduleKey: "profitability", enabled: true },
];

describe("listMemberships entitlement resolution", () => {
  beforeEach(() => {
    findManyMock.mockReset();
  });

  it("selects the entitlement row and returns effective modules for the default plan when absent", async () => {
    findManyMock.mockResolvedValue([membership({ modules: technical })]);

    const [workspace] = await listMemberships("user-1");

    expect(workspace.modules).toEqual([
      "budget",
      "real-estate",
      "development",
      "ai-costs",
      "agents",
      "micro-business",
      "profitability",
    ]);
    const query = findManyMock.mock.calls[0][0];
    expect(query.select.workspace.select.entitlement).toEqual({ select: { planKey: true } });
  });

  it("intersects technical activation with the restricted plan", async () => {
    findManyMock.mockResolvedValue([membership({ planKey: "restricted", modules: technical })]);

    const [workspace] = await listMemberships("user-1");

    expect(workspace.modules).toEqual([
      "budget",
      "real-estate",
      "development",
      "micro-business",
    ]);
  });

  it("keeps disabled technical rows disabled even when the plan allows them", async () => {
    findManyMock.mockResolvedValue([
      membership({
        planKey: "restricted",
        modules: [
          { moduleKey: "budget", enabled: false },
          { moduleKey: "real-estate", enabled: true },
          { moduleKey: "micro-business", enabled: true },
        ],
      }),
    ]);

    const [workspace] = await listMemberships("user-1");

    expect(workspace.modules).toEqual(["real-estate", "micro-business"]);
  });

  it("fails closed when the stored plan key is unknown", async () => {
    findManyMock.mockResolvedValue([membership({ planKey: "legacy-commercial", modules: technical })]);

    const [workspace] = await listMemberships("user-1");

    expect(workspace.modules).toEqual([]);
  });
});
