/**
 * finAPI configuration (M20-01).
 *
 * The bank feature is optional: with no `FINAPI_*` variable set, `getFinApiConfig`
 * returns `null`, no bank route or action is exposed, and the application starts
 * normally. A partial or invalid configuration is an operator mistake and fails
 * loudly on first use — never by silently showing a "not configured" page — while
 * still keeping the application startable, because this module is only loaded by
 * the bank code.
 *
 * Values are read server-side only. Nothing here is exported to the client bundle.
 */

export const FINAPI_VARIABLES = [
  "FINAPI_CLIENT_ID",
  "FINAPI_CLIENT_SECRET",
  "FINAPI_BASE_URL",
  "FINAPI_REDIRECT_URL",
] as const;

export type FinApiConfig = Readonly<{
  clientId: string;
  clientSecret: string;
  /** Access API origin (and optional path prefix), without a trailing slash. HTTPS only. */
  baseUrl: string;
  /** Hosted Web Form 2.0 origin, without a trailing slash. HTTPS only. */
  webFormBaseUrl: string;
  /** Public callback registered with finAPI for server-to-server notifications. */
  redirectUrl: string;
  /** Application origin the browser returns to, used for the post-form redirect. */
  appBaseUrl: string;
  /**
   * False when finAPI's mandator license is UNLICENSED and refuses `redirectUrl`.
   * The hosted form then finalises through the server callback only, and the owner
   * returns to the application manually.
   */
  webFormRedirect: boolean;
}>;

export class FinApiConfigError extends Error {
  constructor(reason: string) {
    super(`finAPI configuration is invalid: ${reason}`);
    this.name = "FinApiConfigError";
  }
}

/**
 * Reads the configuration from an env-like object.
 *
 * - no variable at all: the feature is disabled, `null` is returned;
 * - some but not all: the missing names are reported (never a value);
 * - all present but malformed: the field and the reason are reported.
 */
export function readFinApiConfig(
  env: Record<string, string | undefined> = process.env,
): FinApiConfig | null {
  const values = Object.fromEntries(
    FINAPI_VARIABLES.map((name) => [name, env[name]?.trim() ?? ""]),
  ) as Record<(typeof FINAPI_VARIABLES)[number], string>;

  if (FINAPI_VARIABLES.every((name) => values[name] === "")) {
    return null;
  }

  const missing = FINAPI_VARIABLES.filter((name) => values[name] === "");
  if (missing.length > 0) {
    throw new FinApiConfigError(
      `partially configured; missing ${missing.join(", ")}`,
    );
  }

  const baseUrl = parseBaseUrl(values.FINAPI_BASE_URL);
  const webFormRedirect = parseBoolean(
    env.FINAPI_WEB_FORM_REDIRECT,
    "FINAPI_WEB_FORM_REDIRECT",
    true,
  );

  return {
    clientId: values.FINAPI_CLIENT_ID,
    clientSecret: values.FINAPI_CLIENT_SECRET,
    baseUrl,
    webFormBaseUrl: parseWebFormBaseUrl(env.FINAPI_WEB_FORM_BASE_URL, baseUrl),
    redirectUrl: parseRedirectUrl(values.FINAPI_REDIRECT_URL),
    appBaseUrl: parseAppBaseUrl(env.AUTH_URL, webFormRedirect),
    webFormRedirect,
  };
}

/** Server-only accessor; callers must treat `null` as "feature disabled". */
export function getFinApiConfig(): FinApiConfig | null {
  if (typeof window !== "undefined") {
    throw new Error(
      "getFinApiConfig() was called in the browser. finAPI configuration must never reach a client component.",
    );
  }

  return readFinApiConfig(process.env);
}

function parseBaseUrl(value: string): string {
  return parseHttpsBaseUrl("FINAPI_BASE_URL", value);
}

/** finAPI documents separate hosted-form hosts for sandbox and production. */
const WEB_FORM_BASE_URLS: Record<string, string> = {
  "sandbox.finapi.io": "https://webform-sandbox.finapi.io",
  "live.finapi.io": "https://webform-live.finapi.io",
};

function parseWebFormBaseUrl(
  override: string | undefined,
  baseUrl: string,
): string {
  const value = override?.trim();

  if (value) {
    return parseHttpsBaseUrl("FINAPI_WEB_FORM_BASE_URL", value);
  }

  const host = new URL(baseUrl).hostname;
  const derived = WEB_FORM_BASE_URLS[host];

  if (!derived) {
    throw new FinApiConfigError(
      "FINAPI_WEB_FORM_BASE_URL is required when FINAPI_BASE_URL is not sandbox.finapi.io or live.finapi.io",
    );
  }

  return derived;
}

function parseAppBaseUrl(
  value: string | undefined,
  requireHttps: boolean,
): string {
  if (value === undefined || value.trim() === "") {
    throw new FinApiConfigError(
      "AUTH_URL is required to build the post-authorisation return URL",
    );
  }

  const url = parseUrl("AUTH_URL", value.trim());

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new FinApiConfigError("AUTH_URL must be an HTTP(S) URL");
  }

  // finAPI refuses an HTTP redirectUrl, so a form that carries one needs an HTTPS
  // origin. In callback-only mode (UNLICENSED) the browser return is not used and
  // AUTH_URL may remain the local development origin.
  if (requireHttps && url.protocol !== "https:") {
    throw new FinApiConfigError(
      "AUTH_URL must use HTTPS when the hosted form redirects (use the HTTPS tunnel origin in development)",
    );
  }

  if (url.search !== "" || url.hash !== "") {
    throw new FinApiConfigError("AUTH_URL must not carry a query or a fragment");
  }

  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function parseBoolean(
  value: string | undefined,
  name: string,
  fallback: boolean,
): boolean {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();

  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }

  throw new FinApiConfigError(`${name} must be true or false`);
}

function parseHttpsBaseUrl(name: string, value: string): string {
  const url = parseUrl(name, value);

  if (url.protocol !== "https:") {
    throw new FinApiConfigError(`${name} must use HTTPS`);
  }

  if (url.search !== "" || url.hash !== "") {
    throw new FinApiConfigError(`${name} must not carry a query or a fragment`);
  }

  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function parseRedirectUrl(value: string): string {
  const url = parseUrl("FINAPI_REDIRECT_URL", value);

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new FinApiConfigError("FINAPI_REDIRECT_URL must be an HTTP(S) URL");
  }

  if (url.search !== "" || url.hash !== "") {
    throw new FinApiConfigError("FINAPI_REDIRECT_URL must not carry a query or a fragment");
  }

  return url.toString();
}

function parseUrl(name: string, value: string): URL {
  try {
    const url = new URL(value);
    if (url.username !== "" || url.password !== "") {
      throw new FinApiConfigError(`${name} must not embed credentials`);
    }
    return url;
  } catch (error) {
    if (error instanceof FinApiConfigError) {
      throw error;
    }
    throw new FinApiConfigError(`${name} is not a valid URL`);
  }
}
