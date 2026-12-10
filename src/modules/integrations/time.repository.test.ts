import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const connection = { id: "connection-1", workspaceId: "ws-1" };
let members: Row[] = [];
let snapshots: Row[] = [];
let persons: Row[] = [];
let entries: Row[] = [];
const projectMappings = [
  {
    id: "mapping-1",
    projectId: "project-1",
    repository: "acme/api",
    selector: "REPOSITORY" as const,
    value: "",
  },
];
const recordAuditMock = vi.fn();
const listProjectMappingsMock = vi.fn(async () => projectMappings);

vi.mock("@/modules/audit/repository", () => ({
  recordAuditEventSafely: (...args: unknown[]) => recordAuditMock(...args),
}));
vi.mock("@/modules/micro-business/mapping.repository", () => ({
  listProjectMappings: () => listProjectMappingsMock(),
}));

const prisma = {
  integrationConnection: {
    findFirst: vi.fn(async ({ where }: { where: Row }) =>
      connection.id === where.id && connection.workspaceId === where.workspaceId
        ? connection
        : null,
    ),
  },
  workspaceMember: {
    findFirst: vi.fn(
      async ({ where }: { where: Row }) =>
        members.find(
          (row) => row.workspaceId === where.workspaceId && row.userId === where.userId,
        ) ?? null,
    ),
  },
  timeEntrySnapshot: {
    findMany: vi.fn(async ({ where }: { where: Row }) =>
      snapshots.filter((row) => row.connectionId === where.connectionId),
    ),
  },
  timePersonMapping: {
    findMany: vi.fn(async ({ where }: { where: Row }) =>
      persons.filter(
        (row) =>
          row.workspaceId === where.workspaceId &&
          (where.provider === undefined || row.provider === where.provider),
      ),
    ),
    upsert: vi.fn(
      async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
        const key = where.workspaceId_provider_externalUserId as Row;
        const found = persons.find(
          (row) =>
            row.workspaceId === key.workspaceId &&
            row.provider === key.provider &&
            row.externalUserId === key.externalUserId,
        );
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const row = { id: `person-${persons.length + 1}`, ...create };
        persons.push(row);
        return row;
      },
    ),
    deleteMany: vi.fn(async ({ where }: { where: Row }) => {
      const before = persons.length;
      persons = persons.filter((row) => !(row.id === where.id && row.workspaceId === where.workspaceId));
      return { count: before - persons.length };
    }),
  },
  timeEntry: {
    findMany: vi.fn(async ({ where }: { where: Row }) =>
      entries.filter(
        (row) =>
          row.workspaceId === where.workspaceId &&
          (where.connectionId === undefined ||
            (where.connectionId as { in: unknown[] }).in.includes(row.connectionId)) &&
          (where.externalId === undefined ||
            (where.externalId as { in: unknown[] }).in.includes(row.externalId)),
      ),
    ),
    upsert: vi.fn(
      async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
        const key = where.connectionId_externalId as Row;
        const found = entries.find(
          (row) => row.connectionId === key.connectionId && row.externalId === key.externalId,
        );
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const row = { id: `entry-${entries.length + 1}`, ...create };
        entries.push(row);
        return row;
      },
    ),
  },
};

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));

const {
  deleteTimePersonMapping,
  ingestTimeEntries,
  listTimeEntries,
  listTimePersonMappings,
  saveTimePersonMapping,
  syncGitLabTimeEntries,
} = await import("./time.repository");

beforeEach(() => {
  members = [
    { id: "m-1", workspaceId: "ws-1", userId: "user-1" },
    { id: "m-2", workspaceId: "ws-2", userId: "user-2" },
  ];
  snapshots = [];
  persons = [];
  entries = [];
  vi.clearAllMocks();
});

describe("syncGitLabTimeEntries", () => {
  it("maps timelogs with explicit person and project mappings, leaving unknown values null", async () => {
    snapshots = [
      {
        connectionId: "connection-1",
        provider: "GITLAB",
        externalId: "timelog-1",
        repository: "acme/api",
        mergeRequestNumber: 12,
        userExternalId: "7",
        spentAt: new Date("2026-12-01T00:00:00Z"),
        seconds: 3661,
      },
      {
        connectionId: "connection-1",
        provider: "GITLAB",
        externalId: "timelog-2",
        repository: "acme/api",
        mergeRequestNumber: 13,
        userExternalId: "99",
        spentAt: new Date("2026-12-02T00:00:00Z"),
        seconds: 60,
      },
    ];
    persons = [{ id: "person-1", workspaceId: "ws-1", provider: "GITLAB", externalUserId: "7", userId: "user-1" }];

    const result = await syncGitLabTimeEntries("ws-1", "connection-1");

    expect(result).toEqual({ created: 2, updated: 0, skipped: 0 });
    expect(entries[0]).toMatchObject({
      externalId: "timelog-1",
      personExternalId: "7",
      personUserId: "user-1",
      projectId: "project-1",
      durationMinutes: 62,
    });
    expect(entries[1]).toMatchObject({
      externalId: "timelog-2",
      personUserId: null,
      projectId: "project-1",
    });
  });

  it("re-ingests without duplicating and refreshes a mapping change", async () => {
    snapshots = [
      {
        connectionId: "connection-1",
        provider: "GITLAB",
        externalId: "timelog-1",
        repository: "acme/api",
        mergeRequestNumber: 12,
        userExternalId: "7",
        spentAt: new Date("2026-12-01T00:00:00Z"),
        seconds: 60,
      },
    ];

    expect(await syncGitLabTimeEntries("ws-1", "connection-1")).toMatchObject({ created: 1 });
    persons = [{ id: "person-1", workspaceId: "ws-1", provider: "GITLAB", externalUserId: "7", userId: "user-1" }];

    expect(await syncGitLabTimeEntries("ws-1", "connection-1")).toMatchObject({ updated: 1 });
    expect(entries).toHaveLength(1);
    expect(entries[0].personUserId).toBe("user-1");
  });
});

describe("ingestTimeEntries", () => {
  it("refuses a foreign connection and skips a zero duration", async () => {
    const base = {
      connectionId: "connection-1",
      provider: "GITLAB" as const,
      externalId: "timelog-1",
      repository: "acme/api",
      mergeRequestNumber: null,
      personExternalId: "7",
      personUserId: null,
      projectId: null,
      spentOn: new Date("2026-12-01T00:00:00Z"),
      durationMinutes: 60,
    };

    await expect(
      ingestTimeEntries("ws-2", [{ ...base, connectionId: "connection-1" }]),
    ).rejects.toThrow(/connectionId/);

    expect(await ingestTimeEntries("ws-1", [{ ...base, durationMinutes: 0 }])).toEqual({
      created: 0,
      updated: 0,
      skipped: 1,
    });
  });
});

describe("time person mappings", () => {
  it("upserts a member mapping and audits it without user ids", async () => {
    const saved = await saveTimePersonMapping("ws-1", "user-1", {
      provider: "GITLAB",
      externalUserId: "7",
      userId: "user-1",
    });

    expect(saved).toMatchObject({ provider: "GITLAB", externalUserId: "7", userId: "user-1" });
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "time_person.mapping_write",
        entityType: "TIME_PERSON_MAPPING",
        metadata: { provider: "GITLAB" },
      }),
    );
    expect(await listTimePersonMappings("ws-1")).toHaveLength(1);
  });

  it("refuses a target who is not a workspace member", async () => {
    await expect(
      saveTimePersonMapping("ws-1", "user-1", {
        provider: "GITLAB",
        externalUserId: "7",
        userId: "user-2",
      }),
    ).rejects.toThrow(/member/);
  });

  it("deletes a mapping only inside its workspace and audits the deletion", async () => {
    const saved = await saveTimePersonMapping("ws-1", "user-1", {
      provider: "GITLAB",
      externalUserId: "7",
      userId: "user-1",
    });

    expect(await deleteTimePersonMapping("ws-2", "user-2", saved.id)).toBe(false);
    expect(await deleteTimePersonMapping("ws-1", "user-1", saved.id)).toBe(true);
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "time_person.mapping_delete" }),
    );
  });
});

describe("listTimeEntries", () => {
  it("returns only the workspace's entries", async () => {
    entries = [
      { id: "a", workspaceId: "ws-1", spentOn: new Date("2026-12-01T00:00:00Z") },
      { id: "b", workspaceId: "ws-2", spentOn: new Date("2026-12-01T00:00:00Z") },
    ];

    const list = await listTimeEntries("ws-1");
    expect(list.map((entry) => entry.id)).toEqual(["a"]);
  });
});
