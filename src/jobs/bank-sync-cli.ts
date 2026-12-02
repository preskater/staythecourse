import "dotenv/config";
import { synchroniseAllBankConnections } from "./bank-sync";
import type { BankSyncResult } from "@/modules/bank/sync";

/** Safe summary: statuses and counters only, never a label, an IBAN or a secret. */
function summary(result: BankSyncResult) {
  if (result.status === "SKIPPED") {
    return { status: result.status, reason: result.reason };
  }

  return {
    status: result.status,
    ...(result.status === "SYNCHRONISED"
      ? {}
      : { code: result.code }),
    counters: result.counters,
  };
}

async function main(): Promise<void> {
  const results = await synchroniseAllBankConnections();
  console.log(JSON.stringify(results.map(summary)));
}

main().catch((error) => {
  // The error type only: no payload, token or account identifier reaches the log.
  console.error(
    `[bank-sync] ${error instanceof Error ? error.name : "unknown"}`,
  );
  process.exitCode = 1;
});
