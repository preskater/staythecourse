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
  FINAPI_BASE_URL: "https://sandbox.finapi.io",
  FINAPI_REDIRECT_URL: "https://dashboard.example.test/api/bank/callback",
  AUTH_URL: "https://dashboard.example.test",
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

  it("parses a complete configuration and derives the hosted form origin", () => {
    const config = readFinApiConfig({
      ...VALID,
      FINAPI_BASE_URL: "https://sandbox.finapi.io/",
    });

    expect(config).toEqual({
      clientId: "fictitious-client-id",
      clientSecret: "fictitious-client-secret",
      baseUrl: "https://sandbox.finapi.io",
      webFormBaseUrl: "https://webform-sandbox.finapi.io",
      redirectUrl: "https://dashboard.example.test/api/bank/callback",
      appBaseUrl: "https://dashboard.example.test",
      webFormRedirect: true,
    });
  });

  it("disables the hosted redirect when the license refuses it", () => {
    expect(
      readFinApiConfig({ ...VALID, FINAPI_WEB_FORM_REDIRECT: "false" })
        ?.webFormRedirect,
    ).toBe(false);
  });

  it("refuses an invalid redirect flag", () => {
    expect(() =>
      readFinApiConfig({ ...VALID, FINAPI_WEB_FORM_REDIRECT: "no" }),
    ).toThrow(/FINAPI_WEB_FORM_REDIRECT must be true or false/);
  });

  it("derives the production hosted form origin", () => {
    expect(
      readFinApiConfig({
        ...VALID,
        FINAPI_BASE_URL: "https://live.finapi.io",
      })?.webFormBaseUrl,
    ).toBe("https://webform-live.finapi.io");
  });

  it("accepts an explicit hosted form origin", () => {
    expect(
      readFinApiConfig({
        ...VALID,
        FINAPI_BASE_URL: "https://proxy.example.test/finapi/",
        FINAPI_WEB_FORM_BASE_URL: "https://forms.example.test/",
      })?.webFormBaseUrl,
    ).toBe("https://forms.example.test");
  });

  it("requires the hosted form origin when the API origin is custom", () => {
    expect(() =>
      readFinApiConfig({
        ...VALID,
        FINAPI_BASE_URL: "https://proxy.example.test/finapi",
      }),
    ).toThrow(/FINAPI_WEB_FORM_BASE_URL is required/);
  });

  it("requires AUTH_URL for the browser return", () => {
    const withoutAuthUrl: Record<string, string> = { ...VALID };
    delete withoutAuthUrl.AUTH_URL;

    expect(() => readFinApiConfig(withoutAuthUrl)).toThrow(/AUTH_URL is required/);
  });

  it("requires AUTH_URL to be HTTPS when the hosted form redirects", () => {
    expect(() =>
      readFinApiConfig({ ...VALID, AUTH_URL: "http://localhost:3000" }),
    ).toThrow(/AUTH_URL must use HTTPS/);
  });

  it("allows an HTTP AUTH_URL in callback-only mode", () => {
    const config = readFinApiConfig({
      ...VALID,
      AUTH_URL: "http://localhost:3000",
      FINAPI_WEB_FORM_REDIRECT: "false",
    });

    expect(config?.appBaseUrl).toBe("http://localhost:3000");
  });

  it("keeps an explicit base path prefix", () => {
    const config = readFinApiConfig({
      ...VALID,
      FINAPI_BASE_URL: "https://proxy.example.test/finapi/",
      FINAPI_WEB_FORM_BASE_URL: "https://forms.example.test/",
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
