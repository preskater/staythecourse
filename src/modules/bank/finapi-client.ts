import { z } from "zod";
import { parseRetryAfterSeconds } from "@/modules/integrations/adapter";
import { createRetryingFetch, type RetryPolicy } from "@/modules/integrations/retry";
import type { FinApiConfig } from "./config";

/**
 * Server-only finAPI Access client (M20-01).
 *
 * Scope: authentication and transport only. No database, no budget rule, no React
 * import, no secret ever leaves this module.
 *
 * The flow assumed here is documented in `docs/architecture/finapi-bank-sync.md` and
 * must be confirmed with finAPI before M20-02 ships:
 * - OAuth `client_credentials` against `POST /api/v2/oauth/token` (form body);
 * - data endpoints require a **user** token, obtained by password grant once a finAPI
 *   user identity exists (M20-02). The bank search used by M20-01 is client-level.
 *
 * Safety rules:
 * - the base URL is fixed by configuration; a caller can never pass an absolute URL;
 * - timeouts, retries and page counts are bounded (retries reuse the repository's
 *   `createRetryingFetch`, which honours `Retry-After`);
 * - responses are size-limited and validated with zod before use;
 * - errors carry a safe code, an HTTP status and nothing else — no response body,
 *   token, IBAN or transaction label.
 */

export const FINAPI_ERROR_CODES = [
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "RATE_LIMITED",
  "NETWORK",
  "HTTP_ERROR",
  "INVALID_RESPONSE",
  "REAUTH_REQUIRED",
] as const;

export type FinApiErrorCode = (typeof FINAPI_ERROR_CODES)[number];

export class FinApiError extends Error {
  constructor(
    readonly code: FinApiErrorCode,
    message: string,
    readonly details: { status?: number; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = "FinApiError";
  }

  /** Message safe to persist and display: no token, no response body. */
  toSafeMessage(): string {
    const status = this.details.status ? ` (HTTP ${this.details.status})` : "";
    return `${this.code}${status}`;
  }
}

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 500;
export const DEFAULT_MAX_PAGES = 20;

/** A bank as the interface needs it: identifier and display label, nothing more. */
export type FinApiBank = {
  externalId: string;
  name: string;
  bankCode: string | null;
  bic: string | null;
  city: string | null;
};

export type FinApiBankList = {
  banks: FinApiBank[];
  pagesRead: number;
  /** True when the page bound stopped the read before the last page. */
  truncated: boolean;
};

/** One external bank account, already stripped of its full identifier. */
export type FinApiAccount = {
  externalId: string;
  maskedIban: string;
  currency: string;
  type: string | null;
};

export type FinApiAccountList = {
  accounts: FinApiAccount[];
  pagesRead: number;
  truncated: boolean;
};

/** A booked transaction, with its amount kept as an exact decimal string. */
export type FinApiTransaction = {
  externalId: string;
  accountId: string;
  amount: string;
  currency: string | null;
  purpose: string | null;
  counterpartName: string | null;
  bankBookingDate: string | null;
  valueDate: string | null;
  isAdjustingEntry: boolean;
};

export type FinApiTransactionList = {
  transactions: FinApiTransaction[];
  pagesRead: number;
  truncated: boolean;
};

export type FinApiPendingTransaction = {
  externalId: string;
  accountId: string;
};

export type FinApiPendingList = {
  transactions: FinApiPendingTransaction[];
  pagesRead: number;
  truncated: boolean;
};

/** A hosted Web Form 2.0 created for a connection import or update. */
export type FinApiWebForm = {
  id: string;
  url: string;
  status: string;
  expiresAt: Date | null;
  bankConnectionId: string | null;
};

/** The subset of a finAPI bank connection the dashboard stores. */
export type FinApiBankConnection = {
  externalId: string;
  bankId: string | null;
  bankName: string | null;
  /** Raw finAPI status; mapped to the local enum by the bank domain. */
  status: string | null;
  authorisationExpiresAt: Date | null;
};

export type ListBanksInput = {
  search?: string;
  maxPages?: number;
  pageSize?: number;
  signal?: AbortSignal;
};

export type ListAccountsInput = {
  userToken: string;
  /** Restrict to the accounts of one finAPI bank connection. */
  bankConnectionId?: string;
  maxPages?: number;
  pageSize?: number;
  signal?: AbortSignal;
};

export type ListTransactionsInput = {
  userToken: string;
  /** External finAPI account identifiers; never empty. */
  accountIds: string[];
  /** Calendar day for the incremental import window (YYYY-MM-DD). */
  minImportDate?: string;
  maxImportDate?: string;
  maxPages?: number;
  pageSize?: number;
  signal?: AbortSignal;
};

export type ListPendingTransactionsInput = {
  userToken: string;
  accountIds: string[];
  maxPages?: number;
  pageSize?: number;
  signal?: AbortSignal;
};

export type FinApiClient = {
  listBanks(input?: ListBanksInput): Promise<FinApiBankList>;
  listAccounts(input: ListAccountsInput): Promise<FinApiAccountList>;
  listTransactions(input: ListTransactionsInput): Promise<FinApiTransactionList>;
  listPendingTransactions(
    input: ListPendingTransactionsInput,
  ): Promise<FinApiPendingList>;
  getBank(bankId: string): Promise<FinApiBank>;
  /** Creates an application-managed finAPI user identity (client token). */
  createUser(input: { username: string; password: string; email?: string }): Promise<void>;
  /** Obtains a user token with the password grant; never cached. */
  createUserToken(input: { username: string; password: string }): Promise<string>;
  createBankConnectionImportWebForm(input: {
    userToken: string;
    bankId: string;
    bankConnectionName?: string;
    callbackUrl: string;
    /** Omitted when the mandator license refuses a redirect (FINAPI_WEB_FORM_REDIRECT=false). */
    redirectUrl?: string;
    maxDaysForDownload?: number;
  }): Promise<FinApiWebForm>;
  createBankConnectionUpdateWebForm(input: {
    userToken: string;
    bankConnectionId: string;
    callbackUrl: string;
    redirectUrl?: string;
  }): Promise<FinApiWebForm>;
  getWebForm(input: { userToken: string; webFormId: string }): Promise<FinApiWebForm>;
  getBankConnection(input: {
    userToken: string;
    externalConnectionId: string;
  }): Promise<FinApiBankConnection>;
  deleteBankConnection(input: {
    userToken: string;
    externalConnectionId: string;
  }): Promise<void>;
};

export type FinApiClientOptions = {
  config: FinApiConfig;
  /** Injected by tests: no test performs a real network call. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retryPolicy?: Partial<RetryPolicy>;
  /** Injected by tests so a retry does not wait in real time. */
  sleep?: (delayMs: number) => Promise<void>;
  maxResponseBytes?: number;
};

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
});

const pagingSchema = z.object({
  page: z.number().int().positive(),
  perPage: z.number().int().positive(),
  pageCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
});

const bankSchema = z.object({
  id: z.union([z.number().int(), z.string().min(1)]),
  name: z.string().min(1),
  bankCode: z.string().nullish(),
  bic: z.string().nullish(),
  city: z.string().nullish(),
});

const bankPageSchema = z.object({
  banks: z.array(bankSchema),
  paging: pagingSchema,
});

const accountSchema = z.object({
  id: z.union([z.string(), z.number()]),
  accountNumber: z.string().nullish(),
  iban: z.string().nullish(),
  accountName: z.string().nullish(),
  /** Observed in the sandbox: "accountCurrency" / "accountType". */
  accountCurrency: z.string().regex(/^[A-Za-z]{3}$/).nullish(),
  accountType: z.string().nullish(),
  /** Documented legacy names, kept as a fallback. */
  currency: z.string().regex(/^[A-Za-z]{3}$/).nullish(),
  type: z.string().nullish(),
});

const accountPageSchema = z.object({
  accounts: z.array(accountSchema),
  /** finAPI omits paging when it returns a bounded per-connection list. */
  paging: pagingSchema.optional(),
});

const transactionSchema = z.object({
  id: z.union([z.string(), z.number()]),
  accountId: z.union([z.string(), z.number()]),
  amount: z.union([z.number(), z.string()]),
  currency: z.string().regex(/^[A-Za-z]{3}$/).nullish(),
  purpose: z.string().nullish(),
  counterpartName: z.string().nullish(),
  bankBookingDate: z.string().nullish(),
  valueDate: z.string().nullish(),
  isAdjustingEntry: z.boolean().nullish(),
});

const transactionPageSchema = z.object({
  transactions: z.array(transactionSchema),
  paging: pagingSchema.optional(),
});

const pendingTransactionSchema = z.object({
  id: z.union([z.string(), z.number()]),
  accountId: z.union([z.string(), z.number()]),
});

const pendingPageSchema = z.object({
  pendingTransactions: z.array(pendingTransactionSchema),
  paging: pagingSchema.optional(),
});

const userTokenResponseSchema = z.object({
  access_token: z.string().min(1),
});

/** The user-creation response is not needed beyond a successful call. */
const createdUserSchema = z.record(z.string(), z.unknown());

const webFormSchema = z.object({
  id: z.string().min(1),
  url: z.string().min(1),
  status: z.string().min(1),
  expiresAt: z.string().nullish(),
  bankConnectionId: z.union([z.string(), z.number()]).nullish(),
  /** A completed import form carries the new connection id here. */
  payload: z
    .object({
      bankConnectionId: z.union([z.string(), z.number()]).nullish(),
    })
    .nullish(),
});

const bankConnectionSchema = z.object({
  id: z.union([z.string(), z.number()]),
  bankId: z.union([z.string(), z.number()]).nullish(),
  bankName: z.string().nullish(),
  status: z.string().nullish(),
  expiresAt: z.string().nullish(),
});

export function createFinApiClient(options: FinApiClientOptions): FinApiClient {
  const { config } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const rawFetch = options.fetchImpl ?? fetch;

  // A fresh timeout per attempt: a retry must not inherit the previous attempt's
  // already-expired signal.
  const timedFetch: typeof fetch = (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeout])
      : timeout;
    return rawFetch(input, { ...init, signal });
  };

  const retrying = createRetryingFetch({
    fetchImpl: timedFetch,
    policy: options.retryPolicy,
    sleep: options.sleep,
  });

  let cachedToken: { value: string; expiresAt: number } | null = null;

  async function fetchWithNetworkMapping(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      return await retrying.fetchImpl(url, init);
    } catch (error) {
      if (error instanceof FinApiError) {
        throw error;
      }
      throw new FinApiError("NETWORK", "finAPI est injoignable.");
    }
  }

  async function acquireToken(): Promise<string> {
    const response = await fetchWithNetworkMapping(
      `${config.baseUrl}/api/v2/oauth/token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: config.clientId,
          client_secret: config.clientSecret,
        }).toString(),
        cache: "no-store",
      },
    );

    if (!response.ok) {
      throw classifyFinApiError(response);
    }

    const payload = await readJson(response, tokenResponseSchema, maxResponseBytes);

    cachedToken = {
      value: payload.access_token,
      // Refreshed a minute early so a call never starts with a token about to die.
      expiresAt: Date.now() + Math.max(0, payload.expires_in - 60) * 1000,
    };

    return cachedToken.value;
  }

  async function accessToken(): Promise<{ value: string; cached: boolean }> {
    if (cachedToken && cachedToken.expiresAt > Date.now()) {
      return { value: cachedToken.value, cached: true };
    }

    return { value: await acquireToken(), cached: false };
  }

  /**
   * Sends one authenticated request. A 401 with a token that came from the cache means
   * the token expired between two calls: it is discarded and the request is replayed
   * once. A 401 on a token just acquired, or on a caller-supplied user token, is final.
   */
  async function send(
    origin: string,
    path: string,
    init: RequestInit,
    userToken?: string,
  ): Promise<Response> {
    if (origin !== config.baseUrl && origin !== config.webFormBaseUrl) {
      throw new FinApiError("INVALID_RESPONSE", "Origine finAPI invalide.");
    }
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new FinApiError("INVALID_RESPONSE", "Chemin finAPI invalide.");
    }

    let tokenValue: string;
    let fromCache = false;

    if (userToken !== undefined) {
      tokenValue = userToken;
    } else {
      const token = await accessToken();
      tokenValue = token.value;
      fromCache = token.cached;
    }

    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${tokenValue}`);
    headers.set("accept", "application/json");

    const response = await fetchWithNetworkMapping(`${origin}${path}`, {
      ...init,
      headers,
      cache: "no-store",
    });

    if (response.status === 401 && fromCache) {
      cachedToken = null;
      return send(origin, path, init);
    }

    return response;
  }

  async function requestJson<T>(
    origin: string,
    path: string,
    schema: z.ZodType<T>,
    init: RequestInit,
    userToken?: string,
  ): Promise<T> {
    const response = await send(origin, path, init, userToken);

    if (!response.ok) {
      throw classifyFinApiError(response);
    }

    return readJson(response, schema, maxResponseBytes);
  }

  async function requestOk(
    origin: string,
    path: string,
    init: RequestInit,
    userToken?: string,
  ): Promise<void> {
    const response = await send(origin, path, init, userToken);

    if (!response.ok) {
      throw classifyFinApiError(response);
    }

    // The body is not needed and must not be buffered.
    await response.body?.cancel();
  }

  return {
    async listBanks(input = {}) {
      const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
      const maxPages = input.maxPages ?? DEFAULT_MAX_PAGES;

      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
        throw new RangeError(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
      }
      if (!Number.isInteger(maxPages) || maxPages < 1) {
        throw new RangeError("maxPages must be a positive integer.");
      }

      const banks: FinApiBank[] = [];
      let pagesRead = 0;
      let truncated = false;

      for (let page = 1; page <= maxPages; page += 1) {
        const query = new URLSearchParams({
          page: String(page),
          perPage: String(pageSize),
        });
        const search = input.search?.trim();
        if (search) {
          query.set("search", search);
        }

        const payload = await requestJson(
          config.baseUrl,
          `/api/v2/banks?${query.toString()}`,
          bankPageSchema,
          { method: "GET", signal: input.signal },
        );

        pagesRead += 1;
        banks.push(...payload.banks.map(normaliseBank));

        if (page >= payload.paging.pageCount || payload.banks.length === 0) {
          break;
        }
        if (page === maxPages) {
          truncated = true;
        }
      }

      return { banks, pagesRead, truncated };
    },

    async listAccounts(input) {
      const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
      const maxPages = input.maxPages ?? DEFAULT_MAX_PAGES;

      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
        throw new RangeError(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
      }
      if (!Number.isInteger(maxPages) || maxPages < 1) {
        throw new RangeError("maxPages must be a positive integer.");
      }

      const accounts: FinApiAccount[] = [];
      let pagesRead = 0;
      let truncated = false;

      for (let page = 1; page <= maxPages; page += 1) {
        const query = new URLSearchParams({
          page: String(page),
          perPage: String(pageSize),
        });
        if (input.bankConnectionId) {
          query.set("bankConnectionId", input.bankConnectionId);
        }

        const payload = await requestJson(
          config.baseUrl,
          `/api/v2/accounts?${query.toString()}`,
          accountPageSchema,
          { method: "GET", signal: input.signal },
          input.userToken,
        );

        pagesRead += 1;
        accounts.push(...payload.accounts.map(normaliseAccount));

        const pageCount = payload.paging?.pageCount ?? 1;
        if (page >= pageCount || payload.accounts.length === 0) {
          break;
        }
        if (page === maxPages) {
          truncated = true;
        }
      }

      return { accounts, pagesRead, truncated };
    },

    async listTransactions(input) {
      if (input.accountIds.length === 0) {
        throw new RangeError("accountIds must not be empty.");
      }

      const pageSize = input.pageSize ?? MAX_PAGE_SIZE;
      const maxPages = input.maxPages ?? DEFAULT_MAX_PAGES;

      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
        throw new RangeError(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
      }
      if (!Number.isInteger(maxPages) || maxPages < 1) {
        throw new RangeError("maxPages must be a positive integer.");
      }

      const transactions: FinApiTransaction[] = [];
      let pagesRead = 0;
      let truncated = false;

      for (let page = 1; page <= maxPages; page += 1) {
        const query = new URLSearchParams({
          view: "bankView",
          accountIds: input.accountIds.join(","),
          page: String(page),
          perPage: String(pageSize),
        });
        if (input.minImportDate) {
          query.set("minImportDate", input.minImportDate);
        }
        if (input.maxImportDate) {
          query.set("maxImportDate", input.maxImportDate);
        }

        const payload = await requestJson(
          config.baseUrl,
          `/api/v2/transactions?${query.toString()}`,
          transactionPageSchema,
          { method: "GET", signal: input.signal },
          input.userToken,
        );

        pagesRead += 1;
        transactions.push(...payload.transactions.map(normaliseTransaction));

        const pageCount = payload.paging?.pageCount ?? 1;
        if (page >= pageCount || payload.transactions.length === 0) {
          break;
        }
        if (page === maxPages) {
          truncated = true;
        }
      }

      return { transactions, pagesRead, truncated };
    },

    async listPendingTransactions(input) {
      if (input.accountIds.length === 0) {
        throw new RangeError("accountIds must not be empty.");
      }

      const pageSize = input.pageSize ?? MAX_PAGE_SIZE;
      const maxPages = input.maxPages ?? DEFAULT_MAX_PAGES;

      const transactions: FinApiPendingTransaction[] = [];
      let pagesRead = 0;
      let truncated = false;

      for (let page = 1; page <= maxPages; page += 1) {
        const query = new URLSearchParams({
          accountIds: input.accountIds.join(","),
          page: String(page),
          perPage: String(pageSize),
        });

        const payload = await requestJson(
          config.baseUrl,
          `/api/v2/pendingTransactions?${query.toString()}`,
          pendingPageSchema,
          { method: "GET", signal: input.signal },
          input.userToken,
        );

        pagesRead += 1;
        transactions.push(
          ...payload.pendingTransactions.map((transaction) => ({
            externalId: String(transaction.id),
            accountId: String(transaction.accountId),
          })),
        );

        const pageCount = payload.paging?.pageCount ?? 1;
        if (page >= pageCount || payload.pendingTransactions.length === 0) {
          break;
        }
        if (page === maxPages) {
          truncated = true;
        }
      }

      return { transactions, pagesRead, truncated };
    },

    async getBank(bankId) {
      const bank = await requestJson(
        config.baseUrl,
        `/api/v2/banks/${encodeURIComponent(bankId)}`,
        bankSchema,
        { method: "GET" },
      );

      return normaliseBank(bank);
    },

    async createUser(input) {
      await requestJson(config.baseUrl, "/api/v2/users", createdUserSchema, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: input.username,
          password: input.password,
          ...(input.email ? { email: input.email } : {}),
        }),
      });
    },

    async createUserToken(input) {
      const response = await fetchWithNetworkMapping(
        `${config.baseUrl}/api/v2/oauth/token`,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: "password",
            client_id: config.clientId,
            client_secret: config.clientSecret,
            username: input.username,
            password: input.password,
          }).toString(),
          cache: "no-store",
        },
      );

      if (!response.ok) {
        throw classifyFinApiError(response);
      }

      const payload = await readJson(
        response,
        userTokenResponseSchema,
        maxResponseBytes,
      );

      return payload.access_token;
    },

    async createBankConnectionImportWebForm(input) {
      const body: Record<string, unknown> = {
        bank: { id: bankIdValue(input.bankId) },
        callbacks: { finalised: absoluteHttpUrl(input.callbackUrl) },
      };

      if (input.redirectUrl) {
        body.redirectUrl = absoluteHttpUrl(input.redirectUrl);
      }
      if (input.bankConnectionName) {
        body.bankConnectionName = input.bankConnectionName;
      }
      if (input.maxDaysForDownload !== undefined) {
        body.maxDaysForDownload = input.maxDaysForDownload;
      }

      const form = await requestJson(
        config.webFormBaseUrl,
        "/api/webForms/bankConnectionImport",
        webFormSchema,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        input.userToken,
      );

      return normaliseWebForm(form);
    },

    async createBankConnectionUpdateWebForm(input) {
      const form = await requestJson(
        config.webFormBaseUrl,
        "/api/webForms/bankConnectionUpdate",
        webFormSchema,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bankConnectionId: bankIdValue(input.bankConnectionId),
            callbacks: { finalised: absoluteHttpUrl(input.callbackUrl) },
            ...(input.redirectUrl
              ? { redirectUrl: absoluteHttpUrl(input.redirectUrl) }
              : {}),
          }),
        },
        input.userToken,
      );

      return normaliseWebForm(form);
    },

    async getWebForm(input) {
      const form = await requestJson(
        config.webFormBaseUrl,
        `/api/webForms/${encodeURIComponent(input.webFormId)}`,
        webFormSchema,
        { method: "GET" },
        input.userToken,
      );

      return normaliseWebForm(form);
    },

    async getBankConnection(input) {
      const connection = await requestJson(
        config.baseUrl,
        `/api/v2/bankConnections/${encodeURIComponent(input.externalConnectionId)}`,
        bankConnectionSchema,
        { method: "GET" },
        input.userToken,
      );

      return normaliseBankConnection(connection);
    },

    async deleteBankConnection(input) {
      await requestOk(
        config.baseUrl,
        `/api/v2/bankConnections/${encodeURIComponent(input.externalConnectionId)}`,
        { method: "DELETE" },
        input.userToken,
      );
    },
  };
}

export function classifyFinApiError(response: Response): FinApiError {
  const status = response.status;

  if (status === 401) {
    return new FinApiError("UNAUTHORIZED", "finAPI a refusé l'authentification.", {
      status,
    });
  }

  if (status === 451) {
    return new FinApiError("REAUTH_REQUIRED", "Une réautorisation bancaire est requise.", {
      status,
    });
  }

  if (status === 403) {
    return new FinApiError("FORBIDDEN", "Accès refusé par finAPI.", { status });
  }

  if (status === 404) {
    return new FinApiError("NOT_FOUND", "Ressource finAPI introuvable.", { status });
  }

  if (status === 429) {
    return new FinApiError("RATE_LIMITED", "Quota finAPI atteint.", {
      status,
      retryAfterSeconds: parseRetryAfterSeconds(response),
    });
  }

  return new FinApiError("HTTP_ERROR", "Erreur finAPI.", { status });
}

function normaliseBank(bank: z.infer<typeof bankSchema>): FinApiBank {
  return {
    externalId: String(bank.id),
    name: bank.name,
    bankCode: bank.bankCode ?? null,
    bic: bank.bic ?? null,
    city: bank.city ?? null,
  };
}

function normaliseAccount(
  account: z.infer<typeof accountSchema>,
): FinApiAccount {
  const currency = account.accountCurrency ?? account.currency ?? "";

  return {
    externalId: String(account.id),
    maskedIban: maskAccountIdentifier(account.iban, account.accountNumber),
    currency: currency.toUpperCase(),
    type: account.accountType ?? account.type ?? null,
  };
}

function normaliseTransaction(
  transaction: z.infer<typeof transactionSchema>,
): FinApiTransaction {
  return {
    externalId: String(transaction.id),
    accountId: String(transaction.accountId),
    // Keep the decimal text: the service converts it with Decimal, never a float.
    amount:
      typeof transaction.amount === "string"
        ? transaction.amount
        : String(transaction.amount),
    currency: transaction.currency?.toUpperCase() ?? null,
    purpose: transaction.purpose ?? null,
    counterpartName: transaction.counterpartName ?? null,
    bankBookingDate: transaction.bankBookingDate ?? null,
    valueDate: transaction.valueDate ?? null,
    isAdjustingEntry: transaction.isAdjustingEntry === true,
  };
}

/** The full IBAN or account number never leaves the client. */
function maskAccountIdentifier(
  iban: string | null | undefined,
  accountNumber: string | null | undefined,
): string {
  const value = (iban ?? accountNumber ?? "").replace(/\s+/g, "");

  return value === "" ? "••••" : `•••• ${value.slice(-4)}`;
}

function normaliseWebForm(form: z.infer<typeof webFormSchema>): FinApiWebForm {
  const bankConnectionId =
    form.bankConnectionId ?? form.payload?.bankConnectionId ?? null;

  return {
    id: form.id,
    url: absoluteHttpUrl(form.url),
    status: form.status,
    expiresAt: parseOptionalInstant(form.expiresAt),
    bankConnectionId:
      bankConnectionId === null ? null : String(bankConnectionId),
  };
}

function normaliseBankConnection(
  connection: z.infer<typeof bankConnectionSchema>,
): FinApiBankConnection {
  return {
    externalId: String(connection.id),
    bankId:
      connection.bankId === null || connection.bankId === undefined
        ? null
        : String(connection.bankId),
    bankName: connection.bankName ?? null,
    status: connection.status ?? null,
    authorisationExpiresAt: parseOptionalInstant(connection.expiresAt),
  };
}

/** finAPI bank and connection identifiers are numeric; the wire form accepts both. */
function bankIdValue(value: string): number | string {
  return /^\d+$/.test(value) ? Number(value) : value;
}

function absoluteHttpUrl(value: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new FinApiError("INVALID_RESPONSE", "URL finAPI invalide.");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new FinApiError("INVALID_RESPONSE", "URL finAPI invalide.");
  }

  return url.toString();
}

function parseOptionalInstant(value: string | null | undefined): Date | null {
  if (value === null || value === undefined) {
    return null;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function readJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  maxBytes: number,
): Promise<T> {
  const text = await readLimitedText(response, maxBytes);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FinApiError("INVALID_RESPONSE", "Réponse finAPI illisible.", {
      status: response.status,
    });
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new FinApiError("INVALID_RESPONSE", "Réponse finAPI inattendue.", {
      status: response.status,
    });
  }

  return result.data;
}

/** Reads at most `maxBytes`; an oversized payload is refused instead of buffered. */
async function readLimitedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new FinApiError("INVALID_RESPONSE", "Réponse finAPI trop volumineuse.", {
      status: response.status,
    });
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new FinApiError("INVALID_RESPONSE", "Réponse finAPI trop volumineuse.", {
        status: response.status,
      });
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
}
