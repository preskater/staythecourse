import { describe, expect, it } from "vitest";
import {
  createFinApiClient,
  FinApiError,
  type FinApiClientOptions,
} from "./finapi-client";
import type { FinApiConfig } from "./config";

/**
 * finAPI client tests.
 *
 * Every test injects a fake `fetch`: no test performs a real network call and no
 * test needs a real credential. All identifiers, banks and amounts are fictitious.
 */
const CONFIG: FinApiConfig = {
  clientId: "fictitious-client-id",
  clientSecret: "fictitious-client-secret",
  baseUrl: "https://sandbox.finapi.example",
  redirectUrl: "https://dashboard.example.test/api/bank/callback",
};
const TOKEN = "fictitious-access-token";

const BANKS = [
  {
    id: 280001,
    name: "Banque Fictive",
    bankCode: "280001",
    bic: "FICTFRPPXXX",
    city: "Paris",
  },
  {
    id: "280002",
    name: "Banque Fictive Deux",
    bankCode: null,
    bic: null,
    city: null,
  },
];

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

function tokenResponse(expiresIn = 3600): Response {
  return jsonResponse({
    access_token: TOKEN,
    token_type: "bearer",
    expires_in: expiresIn,
    scope: "all",
  });
}

function bankPage(
  banks: unknown[],
  paging: { page?: number; perPage?: number; pageCount?: number; totalCount?: number } = {},
): Response {
  return jsonResponse({
    banks,
    paging: {
      page: paging.page ?? 1,
      perPage: paging.perPage ?? 100,
      pageCount: paging.pageCount ?? 1,
      totalCount: paging.totalCount ?? banks.length,
    },
  });
}

type Handler = (url: string, init?: RequestInit) => Response;

function queueFetch(handlers: Handler[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });

    const handler = handlers.shift();
    if (!handler) {
      throw new Error(`Unexpected extra request: ${url}`);
    }
    return handler(url, init);
  }) as typeof fetch;

  return { impl, calls };
}

function client(
  handlers: Handler[],
  options: Partial<Omit<FinApiClientOptions, "config">> = {},
) {
  const { impl, calls } = queueFetch(handlers);
  return {
    finApi: createFinApiClient({ config: CONFIG, fetchImpl: impl, ...options }),
    calls,
  };
}

async function caughtError(promise: Promise<unknown>): Promise<FinApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FinApiError);
    return error as FinApiError;
  }

  throw new Error("Expected the call to fail.");
}

describe("createFinApiClient — authentication and nominal read", () => {
  it("acquires a client token with the form-encoded client_credentials grant", async () => {
    const { finApi, calls } = client([
      (url) => {
        expect(url).toBe(`${CONFIG.baseUrl}/api/v2/oauth/token`);
        return tokenResponse();
      },
      () => bankPage([BANKS[0]]),
    ]);

    await finApi.listBanks();

    const tokenInit = calls[0].init;
    expect(tokenInit?.method).toBe("POST");
    expect(new Headers(tokenInit?.headers).get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );

    const body = new URLSearchParams(String(tokenInit?.body));
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("client_id")).toBe(CONFIG.clientId);
    expect(body.get("client_secret")).toBe(CONFIG.clientSecret);
  });

  it("calls the requested endpoint with the bearer token and normalises banks", async () => {
    const { finApi } = client([
      () => tokenResponse(),
      (url, init) => {
        expect(url).toBe(`${CONFIG.baseUrl}/api/v2/banks?page=1&perPage=100`);
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
        return bankPage(BANKS);
      },
    ]);

    const result = await finApi.listBanks();

    expect(result).toEqual({
      banks: [
        {
          externalId: "280001",
          name: "Banque Fictive",
          bankCode: "280001",
          bic: "FICTFRPPXXX",
          city: "Paris",
        },
        {
          externalId: "280002",
          name: "Banque Fictive Deux",
          bankCode: null,
          bic: null,
          city: null,
        },
      ],
      pagesRead: 1,
      truncated: false,
    });
  });

  it("passes the search term and caches the token across calls", async () => {
    const { finApi, calls } = client([
      () => tokenResponse(),
      (url) => {
        expect(url).toBe(
          `${CONFIG.baseUrl}/api/v2/banks?page=1&perPage=100&search=Banque+Fictive`,
        );
        return bankPage([BANKS[0]]);
      },
      () => bankPage([BANKS[1]]),
    ]);

    await finApi.listBanks({ search: " Banque Fictive " });
    await finApi.listBanks();

    expect(calls.filter((call) => call.url.endsWith("/oauth/token"))).toHaveLength(1);
  });

  it("re-acquires the token once when a cached token is refused", async () => {
    const { finApi, calls } = client([
      () => tokenResponse(),
      () => bankPage([BANKS[0]]),
      () => jsonResponse({}, { status: 401 }),
      () => tokenResponse(),
      () => bankPage([BANKS[1]]),
    ]);

    await finApi.listBanks();
    const result = await finApi.listBanks();

    expect(result.banks.map((bank) => bank.externalId)).toEqual(["280002"]);
    expect(calls).toHaveLength(5);
    expect(calls.filter((call) => call.url.endsWith("/oauth/token"))).toHaveLength(2);
  });
});

describe("createFinApiClient — bounded pagination", () => {
  it("reads every page and stops at pageCount", async () => {
    const { finApi } = client([
      () => tokenResponse(),
      (url) => {
        expect(url).toContain("page=1");
        return bankPage([BANKS[0]], { page: 1, pageCount: 2, totalCount: 2 });
      },
      (url) => {
        expect(url).toContain("page=2");
        return bankPage([BANKS[1]], { page: 2, pageCount: 2, totalCount: 2 });
      },
    ]);

    const result = await finApi.listBanks();

    expect(result.banks.map((bank) => bank.externalId)).toEqual(["280001", "280002"]);
    expect(result.pagesRead).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it("reports truncation when the page bound stops the read", async () => {
    const { finApi } = client([
      () => tokenResponse(),
      () => bankPage([BANKS[0]], { page: 1, pageCount: 3, totalCount: 3 }),
      () => bankPage([BANKS[1]], { page: 2, pageCount: 3, totalCount: 3 }),
    ]);

    const result = await finApi.listBanks({ maxPages: 2 });

    expect(result.pagesRead).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it("rejects a page bound outside the documented range before any call", async () => {
    const { finApi, calls } = client([]);

    await expect(finApi.listBanks({ pageSize: 0 })).rejects.toThrow(RangeError);
    await expect(finApi.listBanks({ pageSize: 501 })).rejects.toThrow(RangeError);
    await expect(finApi.listBanks({ maxPages: 0 })).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe("createFinApiClient — error mapping", () => {
  it("maps authentication, permission, not-found and reauthorisation answers", async () => {
    for (const [status, code] of [
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [451, "REAUTH_REQUIRED"],
    ] as const) {
      const { finApi } = client([
        () => tokenResponse(),
        () => jsonResponse({}, { status }),
      ]);

      const error = await caughtError(finApi.listBanks());

      expect(error.code).toBe(code);
      expect(error.details.status).toBe(status);
      expect(error.toSafeMessage()).toBe(`${code} (HTTP ${status})`);
    }
  });

  it("maps 429 with Retry-After and honours it on the next attempt", async () => {
    const sleeps: number[] = [];
    const { finApi, calls } = client(
      [
        () => tokenResponse(),
        () => jsonResponse({}, { status: 429, headers: { "retry-after": "2" } }),
        () => bankPage([BANKS[0]]),
      ],
      {
        retryPolicy: { maxAttempts: 2, maxDelayMs: 10_000 },
        sleep: async (delayMs) => {
          sleeps.push(delayMs);
        },
      },
    );

    const result = await finApi.listBanks();

    expect(result.banks).toHaveLength(1);
    expect(sleeps).toEqual([2000]);
    expect(calls.filter((call) => call.url.includes("/api/v2/banks"))).toHaveLength(2);
  });

  it("maps repeated server failures after a bounded number of attempts", async () => {
    const sleeps: number[] = [];
    const { finApi, calls } = client(
      [
        () => tokenResponse(),
        () => jsonResponse({}, { status: 500 }),
        () => jsonResponse({}, { status: 500 }),
      ],
      {
        retryPolicy: { maxAttempts: 2 },
        sleep: async (delayMs) => {
          sleeps.push(delayMs);
        },
      },
    );

    const error = await caughtError(finApi.listBanks());

    expect(error.code).toBe("HTTP_ERROR");
    expect(calls.filter((call) => call.url.includes("/api/v2/banks"))).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });

  it("maps retryable answers beyond the wait bound without sleeping", async () => {
    const sleeps: number[] = [];
    const { finApi } = client(
      [
        () => tokenResponse(),
        () => jsonResponse({}, { status: 429, headers: { "retry-after": "30" } }),
      ],
      {
        retryPolicy: { maxAttempts: 2, maxDelayMs: 5_000 },
        sleep: async (delayMs) => {
          sleeps.push(delayMs);
        },
      },
    );

    const error = await caughtError(finApi.listBanks());

    expect(error.code).toBe("RATE_LIMITED");
    expect(error.details.retryAfterSeconds).toBe(30);
    expect(sleeps).toEqual([]);
  });

  it("maps transport failures and timeouts to NETWORK", async () => {
    const network = client([
      () => tokenResponse(),
      () => {
        throw new Error("socket closed");
      },
    ]);
    expect(
      (await caughtError(network.finApi.listBanks())).code,
    ).toBe("NETWORK");

    const timeout = client(
      [
        () => tokenResponse(),
        () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      ],
      { retryPolicy: { maxAttempts: 1 } },
    );
    expect(
      (await caughtError(timeout.finApi.listBanks())).code,
    ).toBe("NETWORK");
  });

  it("maps malformed and unexpected payloads to INVALID_RESPONSE", async () => {
    const malformed = client([
      () => tokenResponse(),
      () => new Response("not json", { status: 200 }),
    ]);
    expect(
      (await caughtError(malformed.finApi.listBanks())).code,
    ).toBe("INVALID_RESPONSE");

    const unexpected = client([
      () => tokenResponse(),
      () => jsonResponse({ banks: "not an array", paging: {} }),
    ]);
    expect(
      (await caughtError(unexpected.finApi.listBanks())).code,
    ).toBe("INVALID_RESPONSE");
  });

  it("refuses an oversized payload instead of buffering it", async () => {
    const { finApi } = client(
      [
        () => tokenResponse(),
        () => bankPage([BANKS[0], BANKS[1]]),
      ],
      { maxResponseBytes: 10 },
    );

    const error = await caughtError(finApi.listBanks());

    expect(error.code).toBe("INVALID_RESPONSE");
  });

  it("keeps secrets and payloads out of the safe error", async () => {
    const { finApi } = client([
      () => jsonResponse({ error: "invalid_client", error_description: "bad secret" }, { status: 401 }),
    ]);

    const error = await caughtError(finApi.listBanks());

    expect(error.toSafeMessage()).toBe("UNAUTHORIZED (HTTP 401)");
    expect(error.message).not.toContain(CONFIG.clientSecret);
    expect(error.message).not.toContain("invalid_client");
  });
});
