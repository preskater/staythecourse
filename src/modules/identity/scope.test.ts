import { describe, expect, it } from "vitest";
import {
  appliedRecordScope,
  canChangeScope,
  canRead,
  canWrite,
  RECORD_SCOPES,
  viewerOf,
  visibleTo,
  writableBy,
} from "./scope";
import {
  accountInputSchema,
  transactionUpdateSchema,
} from "@/modules/budget/domain";
import { goalInputSchema, goalUpdateSchema } from "@/modules/budget/goals";

/**
 * The M8-02 scope matrix, as behaviour rather than a comment.
 *
 * The helper is the single source of truth the repositories compose into their `where`
 * clauses: a bug here would open every scoped query at once.
 */

const VIEWER = { workspaceId: "ws-1", userId: "alice" };

describe("record scope matrix", () => {
  it("lets the creator read and write every scope", () => {
    for (const scope of RECORD_SCOPES) {
      const row = { scope, userId: "alice" };
      expect(canRead(row, "alice"), scope).toBe(true);
      expect(canWrite(row, "alice"), scope).toBe(true);
      expect(canChangeScope(row, "alice"), scope).toBe(true);
    }
  });

  it("keeps a private row invisible and unwritable for another member", () => {
    const row = { scope: "PRIVATE" as const, userId: "alice" };
    expect(canRead(row, "bob")).toBe(false);
    expect(canWrite(row, "bob")).toBe(false);
    expect(canChangeScope(row, "bob")).toBe(false);
  });

  it("lets another member read and write a shared row, but not change its scope", () => {
    const row = { scope: "SHARED" as const, userId: "alice" };
    expect(canRead(row, "bob")).toBe(true);
    expect(canWrite(row, "bob")).toBe(true);
    expect(canChangeScope(row, "bob")).toBe(false);
  });

  it("lets another member read a read-only row but not edit it", () => {
    const row = { scope: "READ_ONLY" as const, userId: "alice" };
    expect(canRead(row, "bob")).toBe(true);
    expect(canWrite(row, "bob")).toBe(false);
    expect(canChangeScope(row, "bob")).toBe(false);
  });

  it("fails closed on an unknown scope", () => {
    const row = { scope: "SOMETHING_ELSE" as never, userId: "alice" };
    expect(canRead(row, "bob")).toBe(false);
    expect(canWrite(row, "bob")).toBe(false);
  });

  it("audits the scope the row actually keeps, not a forged request", () => {
    const shared = { scope: "SHARED" as const, canChangeScope: false };

    // A non-creator's forged scope is ignored by the repository: the entry must say so.
    expect(appliedRecordScope(shared, "PRIVATE")).toBe("SHARED");
    expect(appliedRecordScope(shared, undefined)).toBe("SHARED");
    // The creator may move it; the entry names the scope it moved to.
    expect(appliedRecordScope({ scope: "SHARED", canChangeScope: true }, "PRIVATE")).toBe(
      "PRIVATE",
    );
  });

  it("builds the read filter the database applies", () => {
    expect(visibleTo(VIEWER)).toEqual({
      OR: [
        { scope: { in: ["SHARED", "READ_ONLY"] } },
        { userId: "alice" },
      ],
    });
  });

  it("builds the write filter the database applies", () => {
    expect(writableBy(VIEWER)).toEqual({
      OR: [{ scope: "SHARED" }, { userId: "alice" }],
    });
  });

  it("derives a viewer from the session shape", () => {
    expect(viewerOf({ id: "alice", workspace: { id: "ws-1" } })).toEqual(VIEWER);
  });
});

describe("scope input contracts", () => {
  it("defaults a new account to private", () => {
    const parsed = accountInputSchema.parse({
      name: "Courant",
      type: "CHECKING",
      currency: "EUR",
      lowBalanceThreshold: null,
    });

    expect(parsed.scope).toBe("PRIVATE");
  });

  it("leaves an omitted scope unchanged on an edition", () => {
    const parsed = transactionUpdateSchema.parse({
      id: "tx-1",
      accountId: "account-1",
      categoryId: null,
      type: "EXPENSE",
      label: "Courses",
      amount: "-10",
      operationDate: "2026-11-01",
      notes: "",
    });

    expect(parsed.scope).toBeUndefined();
  });

  it("defaults a new goal to private and keeps an edition's omission unchanged", () => {
    const base = {
      name: "Apport",
      targetAmount: "1000",
      currency: "EUR",
      targetDate: "2027-01-01",
      status: "ACTIVE",
      currentAmount: "",
      accountId: "",
    } as const;

    expect(goalInputSchema.parse(base).scope).toBe("PRIVATE");
    expect(goalUpdateSchema.parse({ ...base, id: "goal-1" }).scope).toBeUndefined();
  });
});
