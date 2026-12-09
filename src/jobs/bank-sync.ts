import {
  findConnectionWorkspace,
  listConnectionsForScheduledSync,
} from "@/modules/bank/repository";
import {
  synchroniseBankConnection as runBankSync,
  type BankSyncDependencies,
  type BankSyncResult,
} from "@/modules/bank/sync";

/**
 * Deferred bank synchronisation (M20-05).
 *
 * This is a **job**, not a loop: the web process stays replaceable. A scheduler outside
 * it (cron, systemd timer, platform scheduler) runs `npm run bank:sync` at most once a
 * day. `listConnectionsForScheduledSync` already excludes connections attempted today
 * (UTC), so running the command twice in a day does nothing the second time. Runs are
 * sequential and bounded; a manual refresh today also skips the scheduled pass.
 */

/** Job entry point by identifier; the workspace is looked up server-side. */
export async function synchroniseBankConnection(
  connectionId: string,
  dependencies: BankSyncDependencies = {},
): Promise<BankSyncResult> {
  const connection = await findConnectionWorkspace(connectionId);

  if (!connection) {
    return { status: "SKIPPED", reason: "NOT_FOUND" };
  }

  return runBankSync({
    workspaceId: connection.workspaceId,
    connectionId,
    dependencies: { ...dependencies, trigger: "scheduled", actorId: null },
  });
}

/** One bounded pass over every connection not attempted today, one at a time. */
export async function synchroniseAllBankConnections(
  dependencies: BankSyncDependencies = {},
): Promise<BankSyncResult[]> {
  const now = dependencies.now ?? new Date();
  const connections = await listConnectionsForScheduledSync(now);
  const results: BankSyncResult[] = [];

  for (const connection of connections) {
    results.push(
      await runBankSync({
        workspaceId: connection.workspaceId,
        connectionId: connection.id,
        dependencies: {
          ...dependencies,
          now,
          trigger: "scheduled",
          actorId: null,
        },
      }),
    );
  }

  return results;
}
