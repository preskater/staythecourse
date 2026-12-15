import { describe, expect, it } from "vitest";
import type { ProjectMapping } from "@/modules/micro-business/mapping";
import { minutesFromSeconds, resolveTimeProject, timeEntryFromSnapshot } from "./time";

const snapshot = {
  connectionId: "connection-1",
  provider: "GITLAB" as const,
  externalId: "timelog-1",
  repository: "acme/api",
  mergeRequestNumber: 12,
  userExternalId: "7",
  spentAt: new Date("2026-12-01T00:00:00Z"),
  seconds: 3661,
};

const repositoryMapping: ProjectMapping = {
  id: "mapping-1",
  projectId: "project-1",
  repository: "acme/api",
  selector: "REPOSITORY",
  value: "",
};

describe("minutesFromSeconds", () => {
  it("rounds up to whole minutes and refuses zero or invalid durations", () => {
    expect(minutesFromSeconds(60)).toBe(1);
    expect(minutesFromSeconds(61)).toBe(2);
    expect(minutesFromSeconds(1)).toBe(1);
    expect(minutesFromSeconds(3661)).toBe(62);
    expect(minutesFromSeconds(0)).toBeNull();
    expect(minutesFromSeconds(-1)).toBeNull();
    expect(minutesFromSeconds(1.5)).toBeNull();
  });
});

describe("timeEntryFromSnapshot", () => {
  it("maps the timelog into canonical fields with a whole-minute duration", () => {
    expect(timeEntryFromSnapshot(snapshot)).toEqual({
      connectionId: "connection-1",
      provider: "GITLAB",
      externalId: "timelog-1",
      repository: "acme/api",
      mergeRequestNumber: 12,
      personExternalId: "7",
      spentOn: new Date("2026-12-01T00:00:00Z"),
      durationMinutes: 62,
    });
  });

  it("skips a zero-duration timelog", () => {
    expect(timeEntryFromSnapshot({ ...snapshot, seconds: 0 })).toBeNull();
  });
});

describe("resolveTimeProject", () => {
  it("resolves through a repository mapping only", () => {
    expect(resolveTimeProject("acme/api", [repositoryMapping])).toBe("project-1");

    const branchMapping: ProjectMapping = { ...repositoryMapping, selector: "BRANCH", value: "main" };
    expect(resolveTimeProject("acme/api", [branchMapping])).toBeNull();
    expect(resolveTimeProject("other/repo", [repositoryMapping])).toBeNull();
  });
});
