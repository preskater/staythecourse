import { getPrisma } from "@/lib/db";
import { looksLikeSecret } from "@/modules/ai-costs/source";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { listProjectMappings } from "@/modules/micro-business/mapping.repository";
import type { IntegrationProvider } from "./domain";
import { resolveTimeProject, timeEntryFromSnapshot, type TimeEntryInput } from "./time";

/**
 * Canonical time-entry persistence (M14-06), workspace-scoped.
 *
 * The GitLab path maps the raw `TimeEntrySnapshot` rows stored by M14-03; it never
 * re-fetches timelogs. Future adapters call `ingestTimeEntries` with the same
 * `TimeEntryInput` shape. Re-ingestion updates by `(connection, external id)`, so a
 * re-sync creates no duplicate.
 *
 * Person identity and project attribution are explicit:
 * - an absent `TimePersonMapping` leaves `personUserId` NULL, never guessed;
 * - only a REPOSITORY project mapping applies to a timelog, because it carries no
 *   branch, label or milestone.
 *
 * Reads of person-level time require the owner-only `read-internal-rates` permission;
 * the caller enforces it before calling these functions.
 */

export class InvalidTimeEntryError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`Invalid time entry ${field}: ${reason}`);
    this.name = "InvalidTimeEntryError";
  }
}

export type TimeEntryRecord = {
  id: string;
  connectionId: string;
  provider: IntegrationProvider;
  externalId: string;
  repository: string;
  mergeRequestNumber: number | null;
  personExternalId: string;
  personUserId: string | null;
  projectId: string | null;
  spentOn: Date;
  durationMinutes: number;
};

export type TimePersonMappingRecord = {
  id: string;
  provider: IntegrationProvider;
  externalUserId: string;
  userId: string;
};

export type TimeIngestResult = { created: number; updated: number; skipped: number };

const ENTRY_SELECT = {
  id: true,
  connectionId: true,
  provider: true,
  externalId: true,
  repository: true,
  mergeRequestNumber: true,
  personExternalId: true,
  personUserId: true,
  projectId: true,
  spentOn: true,
  durationMinutes: true,
} as const;

const MAPPING_SELECT = {
  id: true,
  provider: true,
  externalUserId: true,
  userId: true,
} as const;

function text(value: unknown, field: string, max = 200): string {
  if (typeof value !== "string") throw new InvalidTimeEntryError(field, "expected text");
  const trimmed = value.trim();
  if (trimmed === "") throw new InvalidTimeEntryError(field, "is empty");
  if (trimmed.length > max) throw new InvalidTimeEntryError(field, `at most ${max} characters`);
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new InvalidTimeEntryError(field, "contains control characters");
  }
  if (looksLikeSecret(trimmed)) throw new InvalidTimeEntryError(field, "looks like a credential");
  return trimmed;
}

function providerCode(value: unknown): IntegrationProvider {
  if (value !== "GITHUB" && value !== "GITLAB") {
    throw new InvalidTimeEntryError("provider", "unknown provider");
  }
  return value;
}

function spentDay(value: unknown): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidTimeEntryError("spentOn", "expected a date");
  }
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

async function assertConnection(workspaceId: string, connectionId: string): Promise<void> {
  const connection = await getPrisma().integrationConnection.findFirst({
    where: { id: connectionId, workspaceId },
    select: { id: true },
  });
  if (!connection) throw new InvalidTimeEntryError("connectionId", "not found in this workspace");
}

async function personMappings(
  workspaceId: string,
  provider: IntegrationProvider,
): Promise<Map<string, string>> {
  const rows = await getPrisma().timePersonMapping.findMany({
    where: { workspaceId, provider },
    select: { externalUserId: true, userId: true },
  });
  return new Map(rows.map((row) => [row.externalUserId, row.userId]));
}

/** Maps one connection's raw GitLab timelogs into canonical entries. */
export async function syncGitLabTimeEntries(
  workspaceId: string,
  connectionId: string,
): Promise<TimeIngestResult> {
  const snapshots = await getPrisma().timeEntrySnapshot.findMany({
    where: { connectionId, connection: { workspaceId } },
    orderBy: [{ spentAt: "asc" }, { externalId: "asc" }],
    select: {
      connectionId: true,
      provider: true,
      externalId: true,
      repository: true,
      mergeRequestNumber: true,
      userExternalId: true,
      spentAt: true,
      seconds: true,
    },
  });

  const entries = snapshots.flatMap((snapshot) => {
    const entry = timeEntryFromSnapshot(snapshot);
    return entry ? [entry] : [];
  });
  if (entries.length === 0) return { created: 0, updated: 0, skipped: 0 };

  const [persons, mappings] = await Promise.all([
    personMappings(workspaceId, "GITLAB"),
    listProjectMappings(workspaceId),
  ]);

  return ingestTimeEntries(
    workspaceId,
    entries.map((entry) => ({
      ...entry,
      personUserId: persons.get(entry.personExternalId) ?? null,
      projectId: resolveTimeProject(entry.repository, mappings),
    })),
  );
}

/**
 * Upserts canonical entries. Future adapters call this with their own resolved person
 * and project ids; a missing id stays `null`.
 */
export async function ingestTimeEntries(
  workspaceId: string,
  entries: readonly (TimeEntryInput & {
    personUserId: string | null;
    projectId: string | null;
  })[],
): Promise<TimeIngestResult> {
  if (entries.length === 0) return { created: 0, updated: 0, skipped: 0 };

  const connectionIds = [...new Set(entries.map((entry) => entry.connectionId))];
  for (const connectionId of connectionIds) {
    await assertConnection(workspaceId, connectionId);
  }

  const existing = new Set(
    (
      await getPrisma().timeEntry.findMany({
        where: {
          workspaceId,
          connectionId: { in: connectionIds },
          externalId: { in: entries.map((entry) => entry.externalId) },
        },
        select: { connectionId: true, externalId: true },
      })
    ).map((row) => `${row.connectionId}:${row.externalId}`),
  );

  let created = 0;
  let updated = 0;
  let skipped = 0;

  for (const entry of entries) {
    const externalId = text(entry.externalId, "externalId");
    const repository = text(entry.repository, "repository");
    const personExternalId = text(entry.personExternalId, "personExternalId");
    const provider = providerCode(entry.provider);
    const spentOn = spentDay(entry.spentOn);
    if (!Number.isSafeInteger(entry.durationMinutes) || entry.durationMinutes <= 0) {
      skipped += 1;
      continue;
    }
    if (
      entry.mergeRequestNumber !== null &&
      (!Number.isSafeInteger(entry.mergeRequestNumber) || entry.mergeRequestNumber <= 0)
    ) {
      throw new InvalidTimeEntryError("mergeRequestNumber", "expected a positive integer or null");
    }

    const data = {
      provider,
      repository,
      mergeRequestNumber: entry.mergeRequestNumber,
      personExternalId,
      personUserId: entry.personUserId,
      projectId: entry.projectId,
      spentOn,
      durationMinutes: entry.durationMinutes,
    };

    await getPrisma().timeEntry.upsert({
      where: { connectionId_externalId: { connectionId: entry.connectionId, externalId } },
      create: { workspaceId, connectionId: entry.connectionId, externalId, ...data },
      update: data,
    });

    if (existing.has(`${entry.connectionId}:${externalId}`)) updated += 1;
    else created += 1;
  }

  return { created, updated, skipped };
}

/** Explicit provider-user → member mapping; no matching is inferred. */
export async function saveTimePersonMapping(
  workspaceId: string,
  actorId: string,
  input: { provider: unknown; externalUserId: unknown; userId: unknown },
): Promise<TimePersonMappingRecord> {
  const provider = providerCode(input.provider);
  const externalUserId = text(input.externalUserId, "externalUserId", 128);
  const userId = text(input.userId, "userId", 128);

  const prisma = getPrisma();
  const [member, actor] = await Promise.all([
    prisma.workspaceMember.findFirst({
      where: { workspaceId, userId },
      select: { id: true },
    }),
    prisma.workspaceMember.findFirst({
      where: { workspaceId, userId: actorId },
      select: { id: true },
    }),
  ]);
  if (!member) throw new InvalidTimeEntryError("userId", "is not a member of this workspace");
  if (!actor) throw new InvalidTimeEntryError("actorId", "is not a member of this workspace");

  const row = await prisma.timePersonMapping.upsert({
    where: {
      workspaceId_provider_externalUserId: { workspaceId, provider, externalUserId },
    },
    create: { workspaceId, provider, externalUserId, userId },
    update: { userId },
    select: MAPPING_SELECT,
  });

  await recordAuditEventSafely({
    workspaceId,
    actorId,
    action: "time_person.mapping_write",
    entityType: "TIME_PERSON_MAPPING",
    entityId: row.id,
    outcome: "SUCCESS",
    metadata: { provider },
  });

  return { ...row, provider: row.provider as IntegrationProvider };
}

/** `false` when the mapping is not in this workspace. */
export async function deleteTimePersonMapping(
  workspaceId: string,
  actorId: string,
  mappingId: string,
): Promise<boolean> {
  const prisma = getPrisma();
  const actor = await prisma.workspaceMember.findFirst({
    where: { workspaceId, userId: actorId },
    select: { id: true },
  });
  if (!actor) throw new InvalidTimeEntryError("actorId", "is not a member of this workspace");

  const { count } = await prisma.timePersonMapping.deleteMany({
    where: { id: mappingId, workspaceId },
  });
  if (count === 1) {
    await recordAuditEventSafely({
      workspaceId,
      actorId,
      action: "time_person.mapping_delete",
      entityType: "TIME_PERSON_MAPPING",
      entityId: mappingId,
      outcome: "SUCCESS",
    });
  }
  return count === 1;
}

export async function listTimePersonMappings(
  workspaceId: string,
): Promise<TimePersonMappingRecord[]> {
  const rows = await getPrisma().timePersonMapping.findMany({
    where: { workspaceId },
    orderBy: [{ provider: "asc" }, { externalUserId: "asc" }],
    select: MAPPING_SELECT,
  });
  return rows.map((row) => ({ ...row, provider: row.provider as IntegrationProvider }));
}

/** Person-level rows require `read-internal-rates` at the call site. */
export async function listTimeEntries(
  workspaceId: string,
  filters: { projectId?: string; from?: Date; to?: Date; take?: number } = {},
): Promise<TimeEntryRecord[]> {
  return getPrisma().timeEntry.findMany({
    where: {
      workspaceId,
      ...(filters.projectId ? { projectId: filters.projectId } : {}),
      ...(filters.from ? { spentOn: { gte: filters.from } } : {}),
      ...(filters.to ? { spentOn: { lte: filters.to } } : {}),
    },
    orderBy: [{ spentOn: "desc" }, { id: "asc" }],
    take: Math.min(Math.max(filters.take ?? 500, 1), 2000),
    select: ENTRY_SELECT,
  });
}
