import { describe, expect, it } from "vitest";
import {
  authorizationUrls,
  bankCallbackPayloadSchema,
  bankStateQuerySchema,
  callbackOutcome,
  mapFinApiConnectionStatus,
  safeBankErrorCode,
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
