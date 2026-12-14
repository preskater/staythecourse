import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Billing-provider credentials at rest (M16-02), with the real AES-256-GCM helpers and a
 * fake table that honours `select` the way Prisma does. Keys and secrets are fictitious.
 */

type Row = Record<string, unknown> & { id: string; workspaceId: string };
const rows: Row[] = [];
let nextId = 1;

function pick(row: Row, select?: Record<string, boolean>) {
  return select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };
}

const matches = (row: Row, where: Record<string, unknown>) =>
  Object.entries(where).every(([key, value]) => {
    if (value !== null && typeof value === "object" && "not" in value) {
      return row[key] !== (value as { not: unknown }).not;
    }
    return row[key] === value;
  });

const prisma = {
  billingConnection: {
    findMany: vi.fn(async (args: { where: Record<string, unknown>; select: Record<string, boolean> }) =>
      rows.filter((row) => matches(row, args.where)).map((row) => pick(row, args.select)),
    ),
    findFirst: vi.fn(async (args: { where: Record<string, unknown>; select: Record<string, boolean> }) => {
      const row = rows.find((candidate) => matches(candidate, args.where));
      return row ? pick(row, args.select) : null;
    }),
    upsert: vi.fn(
      async (args: {
        where: { workspaceId_provider_instanceUrl: Record<string, unknown> };
        create: Row;
        update: Partial<Row>;
        select: Record<string, boolean>;
      }) => {
        let row = rows.find((candidate) =>
          matches(candidate, args.where.workspaceId_provider_instanceUrl),
        );
        if (row) Object.assign(row, args.update);
        else rows.push((row = { status: "VALID", ...args.create, id: `conn-${nextId++}` }));
        return pick(row, args.select);
      },
    ),
    updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Partial<Row> }) => {
      const hit = rows.filter((row) => matches(row, args.where));
      hit.forEach((row) => Object.assign(row, args.data));
      return { count: hit.length };
    }),
  },
};

const KEY = Buffer.alloc(32, 9).toString("base64");
let encryptionKey = KEY;

vi.mock("@/lib/db", () => ({ getPrisma: () => prisma }));
vi.mock("@/lib/env", () => ({ getServerEnv: () => ({ INTEGRATION_ENCRYPTION_KEY: encryptionKey }) }));

const {
  listBillingConnections,
  readBillingCredential,
  recordBillingSync,
  recordBillingValidation,
  revokeBillingCredential,
  saveBillingCredential,
} = await import("./billing-connections.repository");

const SECRET = "rk_test_fictitious-stripe-restricted-key";
const AT = new Date("2026-12-14T10:00:00Z");

const save = (workspaceId = "ws-1", token = SECRET) =>
  saveBillingCredential(workspaceId, {
    provider: "STRIPE",
    instanceUrl: "",
    token,
    accountLabel: "Studio Fictif",
    grantedScopes: null,
    live: false,
    validatedAt: AT,
  });

beforeEach(() => {
  rows.length = 0;
  encryptionKey = KEY;
});

describe("saveBillingCredential", () => {
  it("stores ciphertext only, which decrypts back to the key, and never lists it", async () => {
    const { id } = await save();

    expect(rows[0].credentialsCiphertext).toMatch(/^v1\./);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(await readBillingCredential("ws-1", id)).toEqual({
      state: "usable",
      id,
      provider: "STRIPE",
      instanceUrl: "",
      token: SECRET,
      live: false,
    });

    const summaries = await listBillingConnections("ws-1");
    expect(JSON.stringify(summaries)).not.toContain(SECRET);
    expect(summaries[0]).toMatchObject({
      accountLabel: "Studio Fictif",
      grantedScopes: null,
      live: false,
      status: "VALID",
    });
  });

  it("rotates in place: one row, the old ciphertext overwritten, reported as a rotation", async () => {
    const first = await save();
    const previous = rows[0].credentialsCiphertext;
    const second = await save("ws-1", "rk_test_fictitious-the-new-key");

    expect(first.rotated).toBe(false);
    expect(second).toEqual({ id: first.id, rotated: true });
    expect(rows).toHaveLength(1);
    expect(rows[0].credentialsCiphertext).not.toBe(previous);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });

  it("scopes reads to the workspace", async () => {
    const { id } = await save();
    expect(await readBillingCredential("ws-other", id)).toBeNull();
    expect(await listBillingConnections("ws-other")).toEqual([]);
  });
});

describe("revocation and validation", () => {
  it("erases the ciphertext on revocation and keeps the row as a tombstone", async () => {
    const { id } = await save();
    expect(await revokeBillingCredential("ws-1", id, AT)).toBe(true);

    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("REVOKED");
    expect(rows[0].credentialsCiphertext).toBeNull();
    expect(await readBillingCredential("ws-1", id)).toEqual({ state: "revoked", id, provider: "STRIPE" });
    expect(await revokeBillingCredential("ws-other", id, AT)).toBe(false);
  });

  it("records a validation success and a refusal, leaving a revoked row untouched", async () => {
    const { id } = await save();

    expect(
      await recordBillingValidation("ws-1", id, {
        ok: true,
        accountLabel: "Studio Renommé",
        grantedScopes: ["customers:read"],
        live: true,
        at: AT,
      }),
    ).toBe(true);
    expect(rows[0]).toMatchObject({
      status: "VALID",
      accountLabel: "Studio Renommé",
      grantedScopes: ["customers:read"],
      scopesReported: true,
      live: true,
    });

    expect(await recordBillingValidation("ws-1", id, { ok: false, errorCode: "UNAUTHORIZED", at: AT })).toBe(true);
    expect(rows[0]).toMatchObject({ status: "INVALID", lastValidationError: "UNAUTHORIZED" });
    expect(await readBillingCredential("ws-1", id)).toEqual({ state: "invalid", id, provider: "STRIPE" });
    expect((await readBillingCredential("ws-1", id, { includeInvalid: true }))?.state).toBe("usable");

    await revokeBillingCredential("ws-1", id, AT);
    expect(await recordBillingValidation("ws-1", id, { ok: false, errorCode: "UNAUTHORIZED", at: AT })).toBe(false);
  });

  it("fails closed when the stored ciphertext cannot be read with the current key", async () => {
    const { id } = await save();
    encryptionKey = Buffer.alloc(32, 4).toString("base64");
    expect(await readBillingCredential("ws-1", id)).toEqual({ state: "unreadable", id, provider: "STRIPE" });
  });

  it("records the last import outcome, scoped to the workspace", async () => {
    const { id } = await save();
    expect(await recordBillingSync("ws-1", id, { ok: false, errorCode: "RATE_LIMITED", at: AT })).toBe(true);
    expect(rows[0]).toMatchObject({ lastSyncError: "RATE_LIMITED" });
    expect(rows[0].lastSyncedAt).toBeUndefined();

    expect(await recordBillingSync("ws-1", id, { ok: true, at: AT })).toBe(true);
    expect(rows[0]).toMatchObject({ lastSyncedAt: AT, lastSyncError: null });
    expect(await recordBillingSync("ws-other", id, { ok: true, at: AT })).toBe(false);
  });
});
