import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiImportDependencies, AiImportInput } from "./ai-import";

const availabilityMock = vi.fn();
const auditMock = vi.fn();

vi.mock("@/modules/catalog/repository", () => ({
  readWorkspaceModuleAvailability: (...args: unknown[]) => availabilityMock(...args),
}));
vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/db", () => ({
  getPrisma: () => {
    throw new Error("database must not be touched when the module is unavailable");
  },
}));

const { importAiProvider } = await import("./ai-import");
const { importCopilotUsage } = await import("./copilot-import");

const request = {
  token: "fictitious-token",
  instanceUrl: "",
  start: new Date("2026-12-01T00:00:00Z"),
  end: new Date("2026-12-31T00:00:00Z"),
  cursor: null,
} as never;

const input: AiImportInput = {
  workspaceId: "ws-1",
  actorId: null,
  connectionKey: "openai-1",
  request,
};

describe("AI import module gate (M19-07)", () => {
  beforeEach(() => {
    availabilityMock.mockReset();
    auditMock.mockReset();
  });

  it.each(["MODULE_DISABLED", "NOT_ENTITLED"] as const)(
    "skips provider cost import when ai-costs is %s without any provider call or write",
    async (reason) => {
      availabilityMock.mockResolvedValue(reason);
      const listCosts = vi.fn();
      const listUsage = vi.fn();
      const organizationTotals = vi.fn();
      const now = vi.fn();
      const dependencies: AiImportDependencies = {
        provider: "OPENAI",
        adapter: { listCosts, listUsage } as never,
        organizationTotals,
        now,
      };

      const result = await importAiProvider(input, dependencies);

      expect(result).toEqual({
        linesImported: 0,
        nextCursor: null,
        stoppedBy: null,
        usageLinesImported: null,
        usageNextCursor: null,
        usageStoppedBy: null,
        warnings: [],
        reconciliation: { status: "INCOMPLETE", currencies: [] },
        skippedReason: reason,
      });
      expect(availabilityMock).toHaveBeenCalledWith("ws-1", "ai-costs");
      expect(listCosts).not.toHaveBeenCalled();
      expect(listUsage).not.toHaveBeenCalled();
      expect(organizationTotals).not.toHaveBeenCalled();
      expect(now).not.toHaveBeenCalled();
      expect(auditMock).not.toHaveBeenCalled();
    },
  );

  it("skips Copilot import when ai-costs is not available without reading seats or days", async () => {
    availabilityMock.mockResolvedValue("NOT_ENTITLED");
    const readSeats = vi.fn();
    const listDays = vi.fn();
    const now = vi.fn();

    const result = await importCopilotUsage(
      { workspaceId: "ws-1", actorId: null, connectionKey: "copilot-1", request },
      { readSeats, listDays, now },
    );

    expect(result).toEqual({
      daysImported: 0,
      seatStatus: "INCOMPLETE",
      nextCursor: null,
      stoppedBy: null,
      skippedReason: "NOT_ENTITLED",
    });
    expect(readSeats).not.toHaveBeenCalled();
    expect(listDays).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });
});
