import "dotenv/config";
import { hashPassword } from "../src/lib/auth/password";
import { todayDateOnly } from "../src/lib/dates";
import { publicEnv } from "../src/lib/env";
import { checkDemoOwnerEmail } from "../src/modules/demo/domain";
import { resetDemoWorkspace } from "../src/modules/demo/reset";
import { newPasswordSchema } from "../src/modules/identity/domain";

/**
 * Rebuilds the fictitious demonstration workspace (M19-02).
 *
 * Run it with `npm run demo:reset`. Only the reserved `demo-workspace` and the
 * dedicated `DEMO_OWNER_EMAIL` account are touched; the production owner and its
 * workspace are never read or written. Output is counts and identifiers only:
 * the password and its hash never reach the logs.
 */
async function main(): Promise<void> {
  const emailCheck = checkDemoOwnerEmail({
    demoEmail: process.env.DEMO_OWNER_EMAIL,
    seedEmail: process.env.SEED_OWNER_EMAIL,
  });
  if (!emailCheck.ok) {
    throw new Error(emailCheck.reason);
  }

  const rawPassword = process.env.DEMO_OWNER_PASSWORD;
  if (!rawPassword) {
    throw new Error("DEMO_OWNER_PASSWORD is required.");
  }
  const password = newPasswordSchema.safeParse(rawPassword);
  if (!password.success) {
    throw new Error(
      `DEMO_OWNER_PASSWORD is invalid: ${password.error.issues[0]?.message ?? "expected a valid password."}`,
    );
  }

  const anchor = todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  const passwordHash = await hashPassword(password.data);
  const summary = await resetDemoWorkspace({
    anchor,
    email: emailCheck.email,
    passwordHash,
    name: process.env.DEMO_OWNER_NAME ?? "Compte démo",
  });

  console.log(`Demo workspace ready: ${summary.workspaceId} (account ${summary.email})`);
  console.log(
    `Fictitious data: ${summary.clients} client(s), ${summary.projects} project(s), ${summary.documents} invoice(s), ${summary.payments} payment(s), ${summary.costEntries} cost entr(ies), ${summary.allocations} allocation(s) — scenarios: profitable, at-risk, incomplete, unallocated.`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    // Nothing to close explicitly: the Prisma client is released with the process.
  });
