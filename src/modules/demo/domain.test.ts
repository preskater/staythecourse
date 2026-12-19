import { describe, expect, it } from "vitest";
import { defaultWorkspaceId } from "@/modules/identity/workspace";
import {
  DEMO_WORKSPACE_ID,
  DEMO_WORKSPACE_NAME,
  checkDemoOwnerEmail,
  isDemoWorkspace,
} from "./domain";

describe("isDemoWorkspace", () => {
  it("matches only the reserved workspace id, never a production workspace", () => {
    expect(isDemoWorkspace({ id: DEMO_WORKSPACE_ID })).toBe(true);
    expect(isDemoWorkspace({ id: defaultWorkspaceId("owner-1") })).toBe(false);
    expect(isDemoWorkspace({ id: "ws-owner-1" })).toBe(false);
  });

  it("keeps the reserved id disjoint from personal workspace ids", () => {
    expect(DEMO_WORKSPACE_ID).not.toBe(defaultWorkspaceId("demo-user"));
    expect(DEMO_WORKSPACE_ID.startsWith("ws-")).toBe(false);
    expect(DEMO_WORKSPACE_NAME.toLowerCase()).toContain("fictives");
  });
});

describe("checkDemoOwnerEmail", () => {
  it("refuses a missing or malformed address", () => {
    expect(checkDemoOwnerEmail({ demoEmail: undefined, seedEmail: undefined }).ok).toBe(false);
    expect(checkDemoOwnerEmail({ demoEmail: "   ", seedEmail: undefined }).ok).toBe(false);
    expect(checkDemoOwnerEmail({ demoEmail: "demo", seedEmail: undefined }).ok).toBe(false);
  });

  it("refuses the production seed address, whatever its case or spacing", () => {
    const result = checkDemoOwnerEmail({
      demoEmail: "  Owner@Example.Test ",
      seedEmail: "owner@example.test",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("SEED_OWNER_EMAIL");
  });

  it("accepts a distinct address and returns it normalised", () => {
    expect(
      checkDemoOwnerEmail({ demoEmail: " Demo@Example.Test ", seedEmail: "owner@example.test" }),
    ).toEqual({ ok: true, email: "demo@example.test" });
    expect(checkDemoOwnerEmail({ demoEmail: "demo@example.test", seedEmail: undefined })).toEqual({
      ok: true,
      email: "demo@example.test",
    });
  });
});
