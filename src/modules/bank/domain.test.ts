import { describe, expect, it } from "vitest";
import {
  BANK_CONNECTION_DISPLAY_LABELS,
  BANK_CONNECTION_DISPLAY_STATES,
  authorizationUrls,
  bankAccountMappingSchema,
  bankCallbackPayloadSchema,
  bankConnectionDisplayState,
  bankStateQuerySchema,
  callbackOutcome,
  isBankOwnerAllowed,
  mapFinApiConnectionStatus,
  safeBankErrorCode,
  suggestedAccountType,
} from "./domain";

describe("mapFinApiConnectionStatus", () => {
  it.each([
    [null, "CONNECTED"],
    ["UPDATED", "CONNECTED"],
    ["UPDATE_IN_PROGRESS", "CONNECTED"],
    ["PENDING", "CONNECTED"],
    ["WEB_FORM_REQUIRED", "REAUTH_REQUIRED"],
    ["EXPIRED", "REAUTH_REQUIRED"],
    ["ERROR", "ERROR"],
  ] as const)("maps %s to %s", (status, expected) => {
    expect(mapFinApiConnectionStatus(status)).toBe(expected);
  });

  it("treats an unknown status as an error, never as connected", () => {
    expect(mapFinApiConnectionStatus("SOMETHING_NEW")).toBe("ERROR");
  });
});

describe("safeBankErrorCode", () => {
  it("keeps a short code and strips free text", () => {
    expect(safeBankErrorCode("BANK_CONNECTION_EXPIRED")).toBe("BANK_CONNECTION_EXPIRED");
    expect(safeBankErrorCode("bank says: access denied")).toBe("BANK_SAYS__ACCESS_DENIED");
    expect(safeBankErrorCode("  ")).toBe("UNKNOWN");
    expect(safeBankErrorCode(null)).toBe("UNKNOWN");
    expect(safeBankErrorCode("x".repeat(200))).toHaveLength(64);
  });
});

describe("bankCallbackPayloadSchema", () => {
  it("accepts the documented finalised callback", () => {
    const parsed = bankCallbackPayloadSchema.parse({
      webFormId: "web-form-1",
      status: "COMPLETED",
      bankConnectionId: 1234,
    });

    expect(callbackOutcome(parsed)).toEqual({
      status: "COMPLETED",
      bankConnectionId: "1234",
      errorCode: null,
    });
  });

  it("refuses an unknown status or a missing web form", () => {
    expect(
      bankCallbackPayloadSchema.safeParse({ webFormId: "wf", status: "DONE" }).success,
    ).toBe(false);
    expect(
      bankCallbackPayloadSchema.safeParse({ status: "COMPLETED" }).success,
    ).toBe(false);
  });

  it("sanitises a provider error code", () => {
    const parsed = bankCallbackPayloadSchema.parse({
      webFormId: "wf",
      status: "COMPLETED_WITH_ERROR",
      errorCode: "bank says: expired",
    });

    expect(callbackOutcome(parsed).errorCode).toBe("BANK_SAYS__EXPIRED");
  });
});

describe("bankStateQuerySchema", () => {
  it("accepts a base64url token and refuses free text", () => {
    expect(bankStateQuerySchema.safeParse("A".repeat(43)).success).toBe(true);
    expect(bankStateQuerySchema.safeParse("state with spaces").success).toBe(false);
    expect(bankStateQuerySchema.safeParse("short").success).toBe(false);
  });
});

describe("authorizationUrls", () => {
  it("carries the state on the callback and on the browser return", () => {
    const urls = authorizationUrls(
      {
        redirectUrl: "https://dashboard.example.test/api/bank/callback",
        appBaseUrl: "http://localhost:3000",
      },
      "state-token",
    );

    expect(urls.callbackUrl).toBe(
      "https://dashboard.example.test/api/bank/callback?state=state-token",
    );
    expect(urls.returnUrl).toBe(
      "http://localhost:3000/api/bank/return?state=state-token",
    );
  });
});

describe("bankConnectionDisplayState", () => {
  const syncedAt = new Date("2026-11-30T10:00:00Z");

  it("distinguishes configuration, absence and each lifecycle state", () => {
    expect(
      bankConnectionDisplayState({
        configured: false,
        status: null,
        lastSyncedAt: null,
      }),
    ).toBe("NOT_CONFIGURED");

    expect(
      bankConnectionDisplayState({
        configured: true,
        status: null,
        lastSyncedAt: null,
      }),
    ).toBe("NOT_CONNECTED");

    expect(
      bankConnectionDisplayState({
        configured: true,
        status: "PENDING",
        lastSyncedAt: null,
      }),
    ).toBe("PENDING");

    expect(
      bankConnectionDisplayState({
        configured: true,
        status: "CONNECTED",
        lastSyncedAt: null,
      }),
    ).toBe("CONNECTED_NEVER_SYNCED");

    expect(
      bankConnectionDisplayState({
        configured: true,
        status: "CONNECTED",
        lastSyncedAt: syncedAt,
      }),
    ).toBe("SYNCED");

    expect(
      bankConnectionDisplayState({
        configured: true,
        status: "REAUTH_REQUIRED",
        lastSyncedAt: null,
      }),
    ).toBe("REAUTH_REQUIRED");

    expect(
      bankConnectionDisplayState({
        configured: true,
        status: "ERROR",
        lastSyncedAt: null,
      }),
    ).toBe("SYNC_ERROR");

    expect(
      bankConnectionDisplayState({
        configured: true,
        status: "DISCONNECTED",
        lastSyncedAt: null,
      }),
    ).toBe("DISCONNECTED");
  });

  it("labels every state in French", () => {
    for (const state of BANK_CONNECTION_DISPLAY_STATES) {
      expect(BANK_CONNECTION_DISPLAY_LABELS[state]).toBeTruthy();
    }
  });
});

describe("suggestedAccountType", () => {
  it.each([
    ["CHECKING", "CHECKING"],
    ["Checking", "CHECKING"],
    ["Current Account", "CHECKING"],
    ["SAVINGS", "SAVINGS"],
    ["Credit Card", "CREDIT_CARD"],
    ["CREDIT_CARD", "CREDIT_CARD"],
    ["CASH", "CASH"],
    ["LOAN", "OTHER"],
    [null, "OTHER"],
  ] as const)("maps %s to %s", (type, expected) => {
    expect(suggestedAccountType(type)).toBe(expected);
  });
});

describe("bankAccountMappingSchema", () => {
  it("accepts an existing-account mapping and a new-account mapping", () => {
    expect(
      bankAccountMappingSchema.safeParse({
        mode: "existing",
        connectionId: "conn-1",
        externalAccountId: "9001",
        accountId: "acc-1",
      }).success,
    ).toBe(true);

    expect(
      bankAccountMappingSchema.safeParse({
        mode: "new",
        connectionId: "conn-1",
        externalAccountId: "9001",
        name: "Compte courant",
        type: "CHECKING",
      }).success,
    ).toBe(true);
  });

  it("refuses an unknown mode or an empty name", () => {
    expect(
      bankAccountMappingSchema.safeParse({
        mode: "later",
        connectionId: "conn-1",
        externalAccountId: "9001",
      }).success,
    ).toBe(false);

    expect(
      bankAccountMappingSchema.safeParse({
        mode: "new",
        connectionId: "conn-1",
        externalAccountId: "9001",
        name: " ",
        type: "CHECKING",
      }).success,
    ).toBe(false);
  });
});

describe("isBankOwnerAllowed", () => {
  it("is owner-only in a personal workspace", () => {
    expect(isBankOwnerAllowed({ kind: "PERSONAL", role: "OWNER" })).toBe(true);
    expect(isBankOwnerAllowed({ kind: "PERSONAL", role: "ADMIN" })).toBe(false);
    expect(isBankOwnerAllowed({ kind: "PERSONAL", role: "MEMBER" })).toBe(false);
    expect(isBankOwnerAllowed({ kind: "PERSONAL", role: "VIEWER" })).toBe(false);
  });

  it("keeps the workspace write permission for company and family workspaces", () => {
    expect(isBankOwnerAllowed({ kind: "COMPANY", role: "MEMBER" })).toBe(true);
    expect(isBankOwnerAllowed({ kind: "FAMILY", role: "ADMIN" })).toBe(true);
  });

  it("turns the personal-workspace rule into an adjustable permission", () => {
    expect(
      isBankOwnerAllowed({
        kind: "PERSONAL",
        role: "MEMBER",
        permissionOverrides: [{ permission: "access-personal-scope", effect: "ALLOW" }],
      }),
    ).toBe(true);
    expect(
      isBankOwnerAllowed({
        kind: "PERSONAL",
        role: "ADMIN",
        permissionOverrides: [{ permission: "access-personal-scope", effect: "DENY" }],
      }),
    ).toBe(false);
  });
});
