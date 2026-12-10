import { resolveProject, type ProjectMapping } from "@/modules/micro-business/mapping";
import type { IntegrationProvider } from "./domain";

/**
 * Canonical time entries (M14-06). Pure, no I/O.
 *
 * GitLab timelogs are mapped from the raw `TimeEntrySnapshot` rows stored by M14-03;
 * future adapters produce the same `TimeEntryInput`. Durations are whole minutes,
 * rounded up per source entry, so no floating point ever reaches the table.
 *
 * A person is known only through an explicit `TimePersonMapping`; an absent mapping
 * stays NULL. A project is resolved from the repository only: a timelog carries no
 * branch, label or milestone, so those M14-01 levels cannot apply.
 */

export type TimeEntryInput = {
  connectionId: string;
  provider: IntegrationProvider;
  /** Source timelog identifier; dedupe key per connection. */
  externalId: string;
  repository: string;
  mergeRequestNumber: number | null;
  /** Provider user id, never a name or an email. */
  personExternalId: string;
  spentOn: Date;
  /** Whole minutes; zero is not a time entry. */
  durationMinutes: number;
};

export type TimeEntrySnapshotLike = {
  connectionId: string;
  provider: IntegrationProvider;
  externalId: string;
  repository: string;
  mergeRequestNumber: number | null;
  userExternalId: string;
  spentAt: Date;
  seconds: number;
};

/** Whole minutes, rounded up; `null` for a zero or invalid duration. */
export function minutesFromSeconds(seconds: number): number | null {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  return Math.ceil(seconds / 60);
}

/** Maps one raw GitLab timelog; `null` when it carries no usable duration. */
export function timeEntryFromSnapshot(snapshot: TimeEntrySnapshotLike): TimeEntryInput | null {
  const durationMinutes = minutesFromSeconds(snapshot.seconds);
  if (durationMinutes === null) return null;

  return {
    connectionId: snapshot.connectionId,
    provider: snapshot.provider,
    externalId: snapshot.externalId,
    repository: snapshot.repository,
    mergeRequestNumber: snapshot.mergeRequestNumber,
    personExternalId: snapshot.userExternalId,
    spentOn: snapshot.spentAt,
    durationMinutes,
  };
}

/** Project resolved through a REPOSITORY mapping only; `null` means unallocated. */
export function resolveTimeProject(
  repository: string,
  mappings: readonly ProjectMapping[],
): string | null {
  const resolution = resolveProject(mappings, {
    repository,
    labels: [],
    milestone: null,
    branch: null,
    paths: [],
  });

  return resolution.status === "resolved" ? resolution.projectId : null;
}
