import { describe, expect, it } from "vitest";
import {
  type ActiveWorkspace,
  createWorkspaceSchema,
  defaultWorkspaceId,
  initialModulesForWorkspaceKind,
  resolveActiveWorkspace,
  resolveSessionWorkspace,
  WORKSPACE_KIND_LABELS,
} from "./workspace";

/** Fictitious workspaces only, oldest first as `listMemberships` returns them. */
const personal: ActiveWorkspace = { id: "ws-user-1", name: "Personnel", kind: "PERSONAL", role: "OWNER", modules: ["budget"] };
const family: ActiveWorkspace = { id: "ws-family", name: "Famille", kind: "FAMILY", role: "VIEWER", modules: [] };

describe("resolveActiveWorkspace", () => {
  it("refuses a user without any membership", () => {
    expect(resolveActiveWorkspace([])).toBeNull();
    expect(resolveActiveWorkspace([], personal.id)).toBeNull();
  });

  it("defaults to the oldest membership, with the role it grants", () => {
    expect(resolveActiveWorkspace([personal, family])).toEqual(personal);
  });

  it("returns the requested workspace with the user's role there", () => {
    expect(resolveActiveWorkspace([personal, family], family.id)).toEqual(family);
  });

  it("reads a foreign workspace id as not found, without falling back", () => {
    // Falling back to the default would answer a request about another workspace
    // with this user's data: the caller must see "not found" instead.
    expect(resolveActiveWorkspace([personal, family], "ws-someone-else")).toBeNull();
  });
});

describe("resolveSessionWorkspace", () => {
  it("keeps the switcher choice when it names a membership", () => {
    expect(resolveSessionWorkspace([personal, family], family.id)).toEqual(family);
  });

  it("falls back to the oldest membership for a stale or foreign choice", () => {
    expect(resolveSessionWorkspace([personal, family], "ws-someone-else")).toEqual(personal);
    expect(resolveSessionWorkspace([personal, family], null)).toEqual(personal);
  });

  it("returns null without any membership", () => {
    expect(resolveSessionWorkspace([], "ws-family")).toBeNull();
  });
});

describe("workspace creation contract", () => {
  it("accepts a company or family workspace and trims its name", () => {
    expect(createWorkspaceSchema.parse({ name: "  Entreprise  ", kind: "COMPANY" })).toEqual({
      name: "Entreprise",
      kind: "COMPANY",
    });
    expect(createWorkspaceSchema.safeParse({ name: "Famille", kind: "FAMILY" }).success).toBe(
      true,
    );
  });

  it("refuses a blank name, a personal workspace and an unknown kind", () => {
    expect(createWorkspaceSchema.safeParse({ name: "  ", kind: "COMPANY" }).success).toBe(false);
    expect(createWorkspaceSchema.safeParse({ name: "Perso", kind: "PERSONAL" }).success).toBe(
      false,
    );
    expect(createWorkspaceSchema.safeParse({ name: "X", kind: "OTHER" }).success).toBe(false);
  });

  it("enables budget everywhere and micro-business on the company side", () => {
    expect(initialModulesForWorkspaceKind("COMPANY")).toEqual(["budget", "micro-business"]);
    expect(initialModulesForWorkspaceKind("FAMILY")).toEqual(["budget"]);
    expect(WORKSPACE_KIND_LABELS).toEqual({
      PERSONAL: "Personnel",
      FAMILY: "Famille",
      COMPANY: "Entreprise",
    });
  });
});

describe("defaultWorkspaceId", () => {
  it("derives from the user id, as the migration backfill does", () => {
    expect(defaultWorkspaceId("user-1")).toBe("ws-user-1");
  });
});
