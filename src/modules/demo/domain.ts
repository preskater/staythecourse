import type { ModuleKey } from "@/modules/catalog/catalog";

/**
 * Demonstration workspace (M19-02).
 *
 * The demo workspace carries no schema flag: it is recognised by its reserved id,
 * never by its name. Its rows are ordinary workspace-scoped rows, so every query
 * already isolates them from a production workspace, and the dedicated demo account
 * has no membership anywhere else.
 */

export const DEMO_WORKSPACE_ID = "demo-workspace";

export const DEMO_WORKSPACE_NAME = "Démonstration — données fictives";

/** Only the modules the fictitious profitability dataset populates. */
export const DEMO_MODULE_KEYS: readonly ModuleKey[] = [
  "development",
  "ai-costs",
  "micro-business",
];

/** True only for the reserved workspace id; a production workspace never matches. */
export function isDemoWorkspace(workspace: { id: string }): boolean {
  return workspace.id === DEMO_WORKSPACE_ID;
}

export type DemoOwnerEmailCheck =
  | { ok: true; email: string }
  | { ok: false; reason: string };

/**
 * Validates the demo account address before any reset writes.
 *
 * The demo reset must never reuse the production owner's address: it rewrites the
 * account's password and would then make the production workspace unreachable.
 */
export function checkDemoOwnerEmail(input: {
  demoEmail: string | undefined;
  seedEmail: string | undefined;
}): DemoOwnerEmailCheck {
  const email = (input.demoEmail ?? "").trim().toLowerCase();
  if (email.length === 0) {
    return { ok: false, reason: "DEMO_OWNER_EMAIL is required." };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, reason: "DEMO_OWNER_EMAIL must be a valid e-mail address." };
  }

  const seed = (input.seedEmail ?? "").trim().toLowerCase();
  if (seed.length > 0 && seed === email) {
    return {
      ok: false,
      reason:
        "DEMO_OWNER_EMAIL must differ from SEED_OWNER_EMAIL: the demo reset never touches the production account.",
    };
  }

  return { ok: true, email };
}
