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
  webFormBaseUrl: "https://webform-sandbox.finapi.example",
  redirectUrl: "https://dashboard.example.test/api/bank/callback",
  appBaseUrl: "https://dashboard.example.test",
  webFormRedirect: true,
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

describe("createFinApiClient — bank connection lifecycle", () => {
  it("creates the finAPI user identity with the client token", async () => {
    const { finApi, calls } = client([
      () => tokenResponse(),
      (url, init) => {
        expect(url).toBe(`${CONFIG.baseUrl}/api/v2/users`);
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
        expect(JSON.parse(String(init?.body))).toEqual({
          id: "stc_user",
          password: "fictitious-password",
        });
        return jsonResponse({ id: "stc_user" });
      },
    ]);

    await finApi.createUser({
      username: "stc_user",
      password: "fictitious-password",
    });

    expect(calls).toHaveLength(2);
  });

  it("obtains a user token with the password grant", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(`${CONFIG.baseUrl}/api/v2/oauth/token`);
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("grant_type")).toBe("password");
        expect(body.get("client_id")).toBe(CONFIG.clientId);
        expect(body.get("client_secret")).toBe(CONFIG.clientSecret);
        expect(body.get("username")).toBe("stc_user");
        expect(body.get("password")).toBe("fictitious-password");
        return jsonResponse({ access_token: "fictitious-user-token" });
      },
    ]);

    await expect(
      finApi.createUserToken({
        username: "stc_user",
        password: "fictitious-password",
      }),
    ).resolves.toBe("fictitious-user-token");
  });

  it("creates a hosted import form with the user token", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(`${CONFIG.webFormBaseUrl}/api/webForms/bankConnectionImport`);
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fictitious-user-token",
        );
        expect(JSON.parse(String(init?.body))).toEqual({
          bank: { id: 280001 },
          bankConnectionName: "staythecourse",
          callbacks: {
            finalised:
              "https://dashboard.example.test/api/bank/callback?state=state-1",
          },
          redirectUrl:
            "https://dashboard.example.test/api/bank/return?state=state-1",
        });
        return jsonResponse({
          id: "web-form-1",
          url: "https://webform-sandbox.finapi.example/wf/1",
          status: "NOT_YET_OPENED",
          expiresAt: "2026-11-25T12:00:00Z",
          bankConnectionId: null,
        });
      },
    ]);

    const form = await finApi.createBankConnectionImportWebForm({
      userToken: "fictitious-user-token",
      bankId: "280001",
      bankConnectionName: "staythecourse",
      callbackUrl:
        "https://dashboard.example.test/api/bank/callback?state=state-1",
      redirectUrl:
        "https://dashboard.example.test/api/bank/return?state=state-1",
    });

    expect(form).toEqual({
      id: "web-form-1",
      url: "https://webform-sandbox.finapi.example/wf/1",
      status: "NOT_YET_OPENED",
      expiresAt: new Date("2026-11-25T12:00:00Z"),
      bankConnectionId: null,
    });
  });

  it("omits redirectUrl when the license refuses it", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(`${CONFIG.webFormBaseUrl}/api/webForms/bankConnectionImport`);
        expect(JSON.parse(String(init?.body))).toEqual({
          bank: { id: 10081 },
          callbacks: {
            finalised:
              "https://dashboard.example.test/api/bank/callback?state=state-3",
          },
        });
        return jsonResponse({
          id: "web-form-3",
          url: "https://webform-sandbox.finapi.example/wf/3",
          status: "NOT_YET_OPENED",
        });
      },
    ]);

    await finApi.createBankConnectionImportWebForm({
      userToken: "fictitious-user-token",
      bankId: "10081",
      callbackUrl:
        "https://dashboard.example.test/api/bank/callback?state=state-3",
    });
  });

  it("creates a hosted update form for an existing connection", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(`${CONFIG.webFormBaseUrl}/api/webForms/bankConnectionUpdate`);
        expect(JSON.parse(String(init?.body))).toEqual({
          bankConnectionId: 1234,
          callbacks: {
            finalised:
              "https://dashboard.example.test/api/bank/callback?state=state-2",
          },
          redirectUrl:
            "https://dashboard.example.test/api/bank/return?state=state-2",
        });
        return jsonResponse({
          id: "web-form-2",
          url: "https://webform-sandbox.finapi.example/wf/2",
          status: "NOT_YET_OPENED",
        });
      },
    ]);

    const form = await finApi.createBankConnectionUpdateWebForm({
      userToken: "fictitious-user-token",
      bankConnectionId: "1234",
      callbackUrl:
        "https://dashboard.example.test/api/bank/callback?state=state-2",
      redirectUrl:
        "https://dashboard.example.test/api/bank/return?state=state-2",
    });

    expect(form.id).toBe("web-form-2");
    expect(form.expiresAt).toBeNull();
    expect(form.bankConnectionId).toBeNull();
  });

  it("reads a hosted form and a bank connection", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(`${CONFIG.webFormBaseUrl}/api/webForms/web-form-1`);
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fictitious-user-token",
        );
        return jsonResponse({
          id: "web-form-1",
          url: "https://webform-sandbox.finapi.example/wf/1",
          status: "COMPLETED",
          payload: { bankConnectionId: 1234 },
        });
      },
      (url) => {
        expect(url).toBe(`${CONFIG.baseUrl}/api/v2/bankConnections/1234`);
        return jsonResponse({
          id: 1234,
          bankId: 280001,
          bankName: "Banque Fictive",
          status: "UPDATED",
          expiresAt: "2026-12-25T12:00:00Z",
        });
      },
    ]);

    await expect(
      finApi.getWebForm({
        userToken: "fictitious-user-token",
        webFormId: "web-form-1",
      }),
    ).resolves.toMatchObject({ status: "COMPLETED", bankConnectionId: "1234" });

    await expect(
      finApi.getBankConnection({
        userToken: "fictitious-user-token",
        externalConnectionId: "1234",
      }),
    ).resolves.toEqual({
      externalId: "1234",
      bankId: "280001",
      bankName: "Banque Fictive",
      status: "UPDATED",
      authorisationExpiresAt: new Date("2026-12-25T12:00:00Z"),
    });
  });

  it("revokes a bank connection", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(`${CONFIG.baseUrl}/api/v2/bankConnections/1234`);
        expect(init?.method).toBe("DELETE");
        return new Response(null, { status: 204 });
      },
    ]);

    await expect(
      finApi.deleteBankConnection({
        userToken: "fictitious-user-token",
        externalConnectionId: "1234",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("createFinApiClient — external accounts", () => {
  it("reads the connection's accounts with the user token and masks the identifier", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(
          `${CONFIG.baseUrl}/api/v2/accounts?page=1&perPage=100&bankConnectionId=1234`,
        );
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fictitious-user-token",
        );
        return jsonResponse({
          accounts: [
            {
              id: 9001,
              iban: "DE89370400440532013000",
              accountNumber: "0532013000",
              accountName: "Account",
              accountType: "Checking",
              accountCurrency: "eur",
              balance: 3270.82,
            },
          ],
        });
      },
    ]);

    const result = await finApi.listAccounts({
      userToken: "fictitious-user-token",
      bankConnectionId: "1234",
    });

    expect(result).toEqual({
      accounts: [
        {
          externalId: "9001",
          maskedIban: "•••• 3000",
          currency: "EUR",
          type: "Checking",
        },
      ],
      pagesRead: 1,
      truncated: false,
    });
    expect(JSON.stringify(result)).not.toContain("DE89370400440532013000");
  });

  it("paginates and reports truncation", async () => {
    const { finApi } = client([
      () =>
        jsonResponse({
          accounts: [
            { id: 1, iban: "DE00000000000000000001", currency: "EUR" },
          ],
          paging: { page: 1, perPage: 100, pageCount: 3, totalCount: 3 },
        }),
      () =>
        jsonResponse({
          accounts: [
            { id: 2, iban: "DE00000000000000000002", currency: "EUR" },
          ],
          paging: { page: 2, perPage: 100, pageCount: 3, totalCount: 3 },
        }),
    ]);

    const result = await finApi.listAccounts({
      userToken: "fictitious-user-token",
      bankConnectionId: "1234",
      maxPages: 2,
    });

    expect(result.accounts.map((account) => account.externalId)).toEqual(["1", "2"]);
    expect(result.pagesRead).toBe(2);
    expect(result.truncated).toBe(true);
  });
});

describe("createFinApiClient — transactions", () => {
  it("reads booked transactions with bankView and keeps the amount text exact", async () => {
    const { finApi } = client([
      (url, init) => {
        expect(url).toBe(
          `${CONFIG.baseUrl}/api/v2/transactions?view=bankView&accountIds=9001&page=1&perPage=100&minImportDate=2026-11-13`,
        );
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fictitious-user-token",
        );
        return jsonResponse({
          transactions: [
            {
              id: 42,
              accountId: 9001,
              amount: "-12.50",
              currency: "eur",
              purpose: "Courses",
              counterpartName: "Marchand",
              bankBookingDate: "2026-11-20",
              valueDate: "2026-11-19",
              isAdjustingEntry: false,
            },
          ],
          paging: { page: 1, perPage: 100, pageCount: 1, totalCount: 1 },
        });
      },
    ]);

    const result = await finApi.listTransactions({
      userToken: "fictitious-user-token",
      accountIds: ["9001"],
      minImportDate: "2026-11-13",
      pageSize: 100,
    });

    expect(result).toEqual({
      transactions: [
        {
          externalId: "42",
          accountId: "9001",
          amount: "-12.50",
          currency: "EUR",
          purpose: "Courses",
          counterpartName: "Marchand",
          bankBookingDate: "2026-11-20",
          valueDate: "2026-11-19",
          isAdjustingEntry: false,
        },
      ],
      pagesRead: 1,
      truncated: false,
    });
  });

  it("counts pending transactions from the pending endpoint", async () => {
    const { finApi } = client([
      (url) => {
        expect(url).toBe(
          `${CONFIG.baseUrl}/api/v2/pendingTransactions?accountIds=9001&page=1&perPage=100`,
        );
        return jsonResponse({
          pendingTransactions: [{ id: 7, accountId: 9001 }],
          paging: { page: 1, perPage: 100, pageCount: 1, totalCount: 1 },
        });
      },
    ]);

    const result = await finApi.listPendingTransactions({
      userToken: "fictitious-user-token",
      accountIds: ["9001"],
      pageSize: 100,
    });

    expect(result).toEqual({
      transactions: [{ externalId: "7", accountId: "9001" }],
      pagesRead: 1,
      truncated: false,
    });
  });

  it("paginates booked transactions and reports truncation", async () => {
    const { finApi } = client([
      () =>
        jsonResponse({
          transactions: [
            {
              id: 1,
              accountId: 9001,
              amount: "10.00",
              bankBookingDate: "2026-11-20",
            },
          ],
          paging: { page: 1, perPage: 100, pageCount: 3, totalCount: 3 },
        }),
      () =>
        jsonResponse({
          transactions: [
            {
              id: 2,
              accountId: 9001,
              amount: "20.00",
              bankBookingDate: "2026-11-21",
            },
          ],
          paging: { page: 2, perPage: 100, pageCount: 3, totalCount: 3 },
        }),
    ]);

    const result = await finApi.listTransactions({
      userToken: "fictitious-user-token",
      accountIds: ["9001"],
      pageSize: 100,
      maxPages: 2,
    });

    expect(result.transactions.map((transaction) => transaction.externalId)).toEqual([
      "1",
      "2",
    ]);
    expect(result.truncated).toBe(true);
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
