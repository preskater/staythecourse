import { describe, expect, it } from "vitest";
import { FinApiConfigError, readFinApiConfig } from "./config";

/**
 * Configuration tests.
 *
 * Values are fictitious on purpose: no test reads a real finAPI credential.
 */
const VALID = {
  FINAPI_CLIENT_ID: "fictitious-client-id",
  FINAPI_CLIENT_SECRET: "fictitious-client-secret",
  FINAPI_BASE_URL: "https://sandbox.finapi.example",
  FINAPI_REDIRECT_URL: "https://dashboard.example.test/api/bank/callback",
};

describe("readFinApiConfig", () => {
  it("disables the feature when no FINAPI_* variable is set", () => {
    expect(readFinApiConfig({})).toBeNull();
    expect(
      readFinApiConfig({
        FINAPI_CLIENT_ID: "  ",
        FINAPI_CLIENT_SECRET: "",
      }),
    ).toBeNull();
  });

  it("parses a complete configuration and normalises the base URL", () => {
    const config = readFinApiConfig({
      ...VALID,
      FINAPI_BASE_URL: "https://sandbox.finapi.example/",
    });

    expect(config).toEqual({
      clientId: "fictitious-client-id",
      clientSecret: "fictitious-client-secret",
      baseUrl: "https://sandbox.finapi.example",
      redirectUrl: "https://dashboard.example.test/api/bank/callback",
    });
  });

  it("keeps an explicit base path prefix", () => {
    const config = readFinApiConfig({
      ...VALID,
      FINAPI_BASE_URL: "https://proxy.example.test/finapi/",
    });

    expect(config?.baseUrl).toBe("https://proxy.example.test/finapi");
  });

  it("refuses a partial configuration and names only the missing variables", () => {
    let error: unknown;
    try {
      readFinApiConfig({
        FINAPI_CLIENT_ID: VALID.FINAPI_CLIENT_ID,
        FINAPI_CLIENT_SECRET: VALID.FINAPI_CLIENT_SECRET,
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(FinApiConfigError);
    expect((error as Error).message).toContain("FINAPI_BASE_URL");
    expect((error as Error).message).toContain("FINAPI_REDIRECT_URL");
    expect((error as Error).message).not.toContain(VALID.FINAPI_CLIENT_SECRET);
  });

  it("requires HTTPS for the base URL", () => {
    expect(() =>
      readFinApiConfig({ ...VALID, FINAPI_BASE_URL: "http://sandbox.finapi.example" }),
    ).toThrow(FinApiConfigError);
  });

  it("refuses a base URL with a query or fragment", () => {
    expect(() =>
      readFinApiConfig({
        ...VALID,
        FINAPI_BASE_URL: "https://sandbox.finapi.example?debug=1",
      }),
    ).toThrow(FinApiConfigError);
    expect(() =>
      readFinApiConfig({
        ...VALID,
        FINAPI_BASE_URL: "https://sandbox.finapi.example#part",
      }),
    ).toThrow(FinApiConfigError);
  });

  it("refuses embedded credentials", () => {
    expect(() =>
      readFinApiConfig({
        ...VALID,
        FINAPI_REDIRECT_URL: "https://user:secret@dashboard.example.test/callback",
      }),
    ).toThrow(FinApiConfigError);
  });

  it("refuses a redirect URL that is not HTTP(S)", () => {
    expect(() =>
      readFinApiConfig({
        ...VALID,
        FINAPI_REDIRECT_URL: "ftp://dashboard.example.test/callback",
      }),
    ).toThrow(FinApiConfigError);
  });

  it("refuses a malformed URL without echoing the value", () => {
    expect(() =>
      readFinApiConfig({ ...VALID, FINAPI_BASE_URL: "not-a-url" }),
    ).toThrow(/FINAPI_BASE_URL is not a valid URL/);
  });
});
