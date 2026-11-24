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

export type ListBanksInput = {
  search?: string;
  maxPages?: number;
  pageSize?: number;
  signal?: AbortSignal;
};

export type FinApiClient = {
  listBanks(input?: ListBanksInput): Promise<FinApiBankList>;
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
   * once. A 401 on a token just acquired is final — retrying would only repeat it.
   */
  async function send(
    path: string,
    init: RequestInit,
  ): Promise<Response> {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new FinApiError("INVALID_RESPONSE", "Chemin finAPI invalide.");
    }

    const token = await accessToken();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token.value}`);
    headers.set("accept", "application/json");

    const response = await fetchWithNetworkMapping(`${config.baseUrl}${path}`, {
      ...init,
      headers,
      cache: "no-store",
    });

    if (response.status === 401 && token.cached) {
      cachedToken = null;
      return send(path, init);
    }

    return response;
  }

  async function requestJson<T>(
    path: string,
    schema: z.ZodType<T>,
    init: RequestInit,
  ): Promise<T> {
    const response = await send(path, init);

    if (!response.ok) {
      throw classifyFinApiError(response);
    }

    return readJson(response, schema, maxResponseBytes);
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
