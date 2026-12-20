import Decimal from "decimal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseDateOnly } from "@/lib/dates";

const readForecastInputsMock = vi.fn();

vi.mock("./forecast.repository", () => ({
  readForecastInputs: (...args: unknown[]) => readForecastInputsMock(...args),
}));

const { getForecastAtCompletion } = await import("./forecast.service");
const { ProfitabilityForbiddenError } = await import("./service");

const AS_OF = parseDateOnly("2026-06-30");
const as = (role: string) => ({ workspace: { id: "ws-1", role } }) as never;

beforeEach(() => {
  readForecastInputsMock.mockReset().mockResolvedValue({
    projects: [
      { id: "P1", name: "Refonte", currency: "EUR", endDate: parseDateOnly("2026-09-30") },
    ],
    revenueDocuments: [],
    costEntries: [],
    estimates: [
      {
        id: "est-1",
        projectId: "P1",
        currency: "EUR",
        amount: new Decimal("200.00"),
        rationale: "Solde du devis",
        recordedOn: parseDateOnly("2026-06-15"),
        createdBy: "user-1",
        createdAt: parseDateOnly("2026-06-15"),
      },
    ],
    overrides: [],
    subscriptions: [],
    businessExpenses: [],
  });
});

describe("getForecastAtCompletion", () => {
  it("computes from the workspace's own rows for the owner", async () => {
    const result = await getForecastAtCompletion(as("OWNER"), { asOf: AS_OF });

    expect(readForecastInputsMock).toHaveBeenCalledWith("ws-1", AS_OF);
    expect(result.ruleVersion).toBe("v1");
    expect(result.projects[0]).toMatchObject({ projectId: "P1", projectName: "Refonte" });
  });

  it.each(["ADMIN", "MEMBER", "VIEWER"])(
    "refuses %s before reading anything: the forecast exposes internal costs",
    async (role) => {
      await expect(getForecastAtCompletion(as(role), { asOf: AS_OF })).rejects.toBeInstanceOf(
        ProfitabilityForbiddenError,
      );
      expect(readForecastInputsMock).not.toHaveBeenCalled();
    },
  );
});
