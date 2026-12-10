import { describe, expect, it } from "vitest";
import { ProviderError } from "./adapter";
import { createGitHubAdapter, nextPageUrl, normaliseGitHubRepository } from "./github";

/**
 * Adapter tests.
 *
 * Every test injects a fake `fetch`: no test performs a real network call, and
 * no test needs a real token.
 */
function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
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

const FICTITIOUS_REPO = {
  id: 1234,
  full_name: "example-owner/example-project",
  html_url: "https://github.com/example-owner/example-project",
  private: true,
  default_branch: "main",
  language: "TypeScript",
  stargazers_count: 3,
  open_issues_count: 1,
  pushed_at: "2026-09-29T10:00:00Z",
  description: "Projet de démonstration",
  topics: ["budget", "demo"],
};

describe("createGitHubAdapter — nominal case", () => {
  it("normalises a repository and keeps only the fields the interface needs", async () => {
    const { impl } = queueFetch([() => jsonResponse([FICTITIOUS_REPO])]);

    const outcome = await createGitHubAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "",
      owner: null,
      fetchImpl: impl,
    });

    expect(outcome.projects).toHaveLength(1);
    expect(outcome.projects[0]).toEqual({
      externalId: "1234",
      externalUrl: "https://github.com/example-owner/example-project",
      name: "example-owner/example-project",
      visibility: "private",
      metrics: {
        defaultBranch: "main",
        language: "TypeScript",
        stars: 3,
        openIssues: 1,
        lastPushAt: "2026-09-29T10:00:00Z",
        hasDescription: true,
        topicCount: 2,
      },
    });
    expect(outcome.fetchedAt).toBeInstanceOf(Date);
  });

  it("keeps only the presence of a description, never its text", () => {
    const metrics = normaliseGitHubRepository(FICTITIOUS_REPO).metrics;

    expect(JSON.stringify(metrics)).not.toContain("Projet de démonstration");
  });

  it("reads a null or blank description as missing, and no topics as zero", () => {
    expect(
      normaliseGitHubRepository({ ...FICTITIOUS_REPO, description: null, topics: [] }).metrics,
    ).toMatchObject({ hasDescription: false, topicCount: 0 });
    expect(
      normaliseGitHubRepository({ ...FICTITIOUS_REPO, description: "   " }).metrics,
    ).toMatchObject({ hasDescription: false });
  });

  it("reads absent fields as unknown rather than missing", () => {
    const partial: Record<string, unknown> = { ...FICTITIOUS_REPO };
    delete partial.description;
    delete partial.topics;

    expect(normaliseGitHubRepository(partial).metrics).toMatchObject({
      hasDescription: null,
      topicCount: null,
    });
  });

  it("sends the token in a header and never in the URL", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([])]);

    await createGitHubAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "",
      owner: null,
      fetchImpl: impl,
    });

    const [call] = calls;
    expect(call.url).not.toContain("fictitious-token");
    expect((call.init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer fictitious-token",
    );
  });

  it("lists the organisation repositories when an owner is configured", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([])]);

    await createGitHubAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "",
      owner: "example-org",
      fetchImpl: impl,
    });

    expect(calls[0].url).toContain("/orgs/example-org/repos");
  });

  it("follows the pagination link and stops on the last page", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse([FICTITIOUS_REPO], {
          headers: {
            link: '<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=2>; rel="last"',
          },
        }),
      () => jsonResponse([{ ...FICTITIOUS_REPO, id: 5678 }]),
    ]);

    const outcome = await createGitHubAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "",
      owner: null,
      fetchImpl: impl,
    });

    expect(outcome.projects.map((project) => project.externalId)).toEqual(["1234", "5678"]);
    expect(calls).toHaveLength(2);
  });

  it("never exceeds the page budget", async () => {
    const alwaysNext: Handler = () =>
      jsonResponse([FICTITIOUS_REPO], {
        headers: { link: '<https://api.github.com/user/repos?page=2>; rel="next"' },
      });

    const { impl, calls } = queueFetch([alwaysNext, alwaysNext, alwaysNext]);

    await createGitHubAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "",
      owner: null,
      fetchImpl: impl,
      maxPages: 2,
    });

    expect(calls).toHaveLength(2);
  });
});

describe("createGitHubAdapter — error cases", () => {
  it("maps a 401 to UNAUTHORIZED", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "Bad credentials" }, { status: 401 })]);

    await expect(
      createGitHubAdapter().listProjects({
        token: "revoked-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("maps an exhausted quota to RATE_LIMITED, not to a generic failure", async () => {
    const { impl } = queueFetch([
      () =>
        jsonResponse(
          { message: "API rate limit exceeded" },
          {
            status: 403,
            headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" },
          },
        ),
    ]);

    await expect(
      createGitHubAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("maps an unknown organisation to NOT_FOUND", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "Not Found" }, { status: 404 })]);

    await expect(
      createGitHubAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: "unknown-org",
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("maps a server error to HTTP_ERROR", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "boom" }, { status: 502 })]);

    await expect(
      createGitHubAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "HTTP_ERROR", details: { status: 502 } });
  });

  it("maps an unreadable body to INVALID_RESPONSE", async () => {
    const { impl } = queueFetch([
      () => new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }),
    ]);

    await expect(
      createGitHubAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("rejects a payload that is not a list of repositories", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "unexpected shape" })]);

    await expect(
      createGitHubAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("rejects a repository without a usable identity", () => {
    expect(() =>
      normaliseGitHubRepository({ id: 1, html_url: "https://example.test" }),
    ).toThrow(ProviderError);
  });

  it("maps a transport failure to NETWORK", async () => {
    const { impl } = queueFetch([
      () => {
        throw new TypeError("fetch failed");
      },
    ]);

    await expect(
      createGitHubAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "NETWORK" });
  });

  it("never leaks the token through the persisted error message", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "Bad credentials" }, { status: 401 })]);

    try {
      await createGitHubAdapter().listProjects({
        token: "super-secret-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      });
      expect.unreachable("the adapter should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).toSafeMessage()).toBe("UNAUTHORIZED (HTTP 401)");
      expect((error as ProviderError).toSafeMessage()).not.toContain("super-secret-token");
    }
  });
});

describe("nextPageUrl", () => {
  it("returns null without a Link header", () => {
    expect(nextPageUrl(null)).toBeNull();
  });

  it("returns null when only previous and last are announced", () => {
    expect(
      nextPageUrl('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=9>; rel="last"'),
    ).toBeNull();
  });

  it("extracts the next page URL", () => {
    expect(nextPageUrl('<https://api.github.com/x?page=3>; rel="next"')).toBe(
      "https://api.github.com/x?page=3",
    );
  });
});

/** Fictitious issues only: no real repository, title or contributor. */
const FICTITIOUS_ISSUE = {
  id: 900001,
  number: 42,
  title: "Le total mensuel ignore les remboursements",
  html_url: "https://github.com/example-owner/example-project/issues/42",
  comments: 0,
  created_at: "2026-09-27T08:00:00Z",
  updated_at: "2026-09-29T09:30:00Z",
  labels: [{ name: "bug" }, "budget"],
  user: { login: "contributor-one" },
  assignees: [{ login: "contributor-four" }, { login: "contributor-five" }],
  milestone: { number: 1, title: "V1 — socle", state: "open" },
};

const FICTITIOUS_PULL_REQUEST = {
  ...FICTITIOUS_ISSUE,
  id: 900002,
  number: 43,
  title: "Corrige le calcul des remboursements",
  html_url: "https://github.com/example-owner/example-project/pull/43",
  comments: 2,
  pull_request: { url: "https://api.github.com/repos/example-owner/example-project/pulls/43" },
};

function project(name: string, lastPushAt: string) {
  return {
    externalId: name,
    externalUrl: `https://github.com/${name}`,
    name,
    visibility: "private",
    metrics: { lastPushAt },
  };
}

function listIssuesRequest(projects: ReturnType<typeof project>[], impl: typeof fetch, extra = {}) {
  return {
    token: "fictitious-token",
    instanceUrl: "",
    owner: null,
    projects,
    fetchImpl: impl,
    ...extra,
  };
}

describe("createGitHubAdapter — issues", () => {
  it("normalises open issues and tells pull requests apart", async () => {
    const { impl, calls } = queueFetch([
      () => jsonResponse([FICTITIOUS_ISSUE, FICTITIOUS_PULL_REQUEST]),
    ]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-29T10:00:00Z")], impl),
    );

    expect(calls[0].url).toContain("/repos/example-owner/example-project/issues?state=open");
    expect(calls[0].url).toContain("sort=created");
    expect(outcome.supported).toBe(true);
    expect(outcome.repositoriesScanned).toBe(1);
    expect(outcome.repositoriesSkipped).toBe(0);
    expect(outcome.repositoriesFailed).toBe(0);
    expect(outcome.issues[0]).toEqual({
      externalId: "900001",
      kind: "ISSUE",
      repository: "example-owner/example-project",
      number: 42,
      title: "Le total mensuel ignore les remboursements",
      url: "https://github.com/example-owner/example-project/issues/42",
      authorLogin: "contributor-one",
      // Assignees and milestone are kept as plain values: no provider object is stored.
      assignees: ["contributor-four", "contributor-five"],
      milestone: "V1 — socle",
      commentsCount: 0,
      // Labels mix strings and objects in the same payload; only names are kept.
      labels: ["bug", "budget"],
      openedAt: new Date("2026-09-27T08:00:00Z"),
      activityAt: new Date("2026-09-29T09:30:00Z"),
    });
    // The endpoint returns both kinds: the discriminator is the pull_request key.
    expect(outcome.issues[1].kind).toBe("PULL_REQUEST");
  });

  it("leaves assignees empty and milestone null when the payload has none", async () => {
    const { impl } = queueFetch([
      () => jsonResponse([{ ...FICTITIOUS_ISSUE, assignees: [], milestone: null }]),
    ]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(outcome.issues[0].assignees).toEqual([]);
    expect(outcome.issues[0].milestone).toBeNull();
  });

  it("survives an issue payload without the new fields at all", async () => {
    // An older API version, or a payload that never carried them: absence must mean
    // "empty", not a crash and not a fabricated value.
    const payload: Record<string, unknown> = { ...FICTITIOUS_ISSUE };
    delete payload.assignees;
    delete payload.milestone;
    const { impl } = queueFetch([() => jsonResponse([payload])]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(outcome.issues[0].assignees).toEqual([]);
    expect(outcome.issues[0].milestone).toBeNull();
  });

  it("queries the most recently pushed repositories first, and reports the rest as not read", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([]), () => jsonResponse([])]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest(
        [
          project("example-owner/quiet", "2025-01-05T10:00:00Z"),
          project("example-owner/busy", "2026-09-30T10:00:00Z"),
          project("example-owner/middle", "2026-08-01T10:00:00Z"),
        ],
        impl,
        { maxRepositories: 2 },
      ),
    );

    expect(calls.map((call) => call.url)).toEqual([
      expect.stringContaining("/repos/example-owner/busy/issues"),
      expect.stringContaining("/repos/example-owner/middle/issues"),
    ]);
    expect(outcome.repositoriesScanned).toBe(2);
    // Not read is not "nothing open": the count travels with the result.
    expect(outcome.repositoriesSkipped).toBe(1);
  });

  it("keeps the other repositories when one is refused", async () => {
    const { impl } = queueFetch([
      () => jsonResponse({ message: "Not Found" }, { status: 404 }),
      () => jsonResponse([FICTITIOUS_ISSUE]),
    ]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest(
        [
          project("example-owner/renamed", "2026-09-30T10:00:00Z"),
          project("example-owner/example-project", "2026-09-29T10:00:00Z"),
        ],
        impl,
      ),
    );

    expect(outcome.issues).toHaveLength(1);
    expect(outcome.repositoriesScanned).toBe(1);
    expect(outcome.repositoriesFailed).toBe(1);
  });

  it("fails the run when every repository is refused, instead of publishing an empty list", async () => {
    const { impl } = queueFetch([
      () => jsonResponse({ message: "Not Found" }, { status: 404 }),
      () => jsonResponse({ message: "Not Found" }, { status: 404 }),
    ]);

    await expect(
      createGitHubAdapter().listIssues(
        listIssuesRequest(
          [
            project("example-owner/renamed", "2026-09-30T10:00:00Z"),
            project("example-owner/moved", "2026-09-30T09:00:00Z"),
          ],
          impl,
        ),
      ),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it("fails the run on a rate limit: a partial view must not look complete", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse(
          { message: "API rate limit exceeded" },
          { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" } },
        ),
    ]);

    await expect(
      createGitHubAdapter().listIssues(
        listIssuesRequest(
          [
            project("example-owner/one", "2026-09-30T10:00:00Z"),
            project("example-owner/two", "2026-09-29T10:00:00Z"),
          ],
          impl,
        ),
      ),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // It stops at the first refusal rather than hammering the remaining repositories.
    expect(calls).toHaveLength(1);
  });

  it("rejects an issue without a readable date instead of dating it now", async () => {
    const { impl } = queueFetch([
      () => jsonResponse([{ ...FICTITIOUS_ISSUE, created_at: null }]),
    ]);

    await expect(
      createGitHubAdapter().listIssues(
        listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("rejects a title-less issue rather than storing a blank row", async () => {
    const { impl } = queueFetch([() => jsonResponse([{ ...FICTITIOUS_ISSUE, title: "" }])]);

    await expect(
      createGitHubAdapter().listIssues(
        listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("makes no request when there is no repository to inspect", async () => {
    const { impl, calls } = queueFetch([]);

    const outcome = await createGitHubAdapter().listIssues(listIssuesRequest([], impl));

    expect(calls).toHaveLength(0);
    expect(outcome.issues).toEqual([]);
    expect(outcome.repositoriesScanned).toBe(0);
  });

  it("never sends the token in the URL of an issue request", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([])]);

    await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(calls[0].url).not.toContain("fictitious-token");
    expect((calls[0].init?.headers as Record<string, string>)["PRIVATE-TOKEN"]).toBeUndefined();
  });
});

describe("createGitHubAdapter — conditional requests", () => {
  const ISSUES_URL =
    "https://api.github.com/repos/example-owner/example-project/issues?state=open&sort=created&direction=desc&per_page=50";
  const ISSUES_RESOURCE = `v1 ${ISSUES_URL}`;
  const notModified = () => new Response(null, { status: 304 });

  it("sends the stored validator and reports a 304 as not modified, with no rows", async () => {
    const { impl, calls } = queueFetch([notModified]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl, {
        cache: new Map([[ISSUES_RESOURCE, { etag: '"abc"', lastModified: "Wed, 30 Sep 2026 10:00:00 GMT" }]]),
      }),
    );

    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["If-None-Match"]).toBe('"abc"');
    expect(headers["If-Modified-Since"]).toBe("Wed, 30 Sep 2026 10:00:00 GMT");
    expect(outcome.issues).toEqual([]);
    expect(outcome.checks).toEqual([
      {
        resource: ISSUES_RESOURCE,
        repository: "example-owner/example-project",
        notModified: true,
        validator: null,
      },
    ]);
    // A 304 is a successful read, not a skipped or failed repository.
    expect(outcome).toMatchObject({ repositoriesScanned: 1, repositoriesFailed: 0 });
  });

  it("reads a 200 in full and returns the new validators", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse([FICTITIOUS_ISSUE], {
          headers: { etag: 'W/"v2"', "last-modified": "Thu, 01 Oct 2026 08:00:00 GMT" },
        }),
    ]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl, {
        cache: new Map([[ISSUES_RESOURCE, { etag: '"abc"', lastModified: null }]]),
      }),
    );

    expect((calls[0].init?.headers as Record<string, string>)["If-None-Match"]).toBe('"abc"');
    expect(outcome.issues).toHaveLength(1);
    expect(outcome.checks).toEqual([
      {
        resource: ISSUES_RESOURCE,
        repository: "example-owner/example-project",
        notModified: false,
        validator: { etag: 'W/"v2"', lastModified: "Thu, 01 Oct 2026 08:00:00 GMT" },
      },
    ]);
  });

  it("sends no conditional header without a stored validator", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([])]);

    await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["If-None-Match"]).toBeUndefined();
    expect(headers["If-Modified-Since"]).toBeUndefined();
  });

  it("handles mixed answers: one repository unchanged, one changed, one refused", async () => {
    const { impl } = queueFetch([
      notModified,
      () => jsonResponse([FICTITIOUS_ISSUE], { headers: { etag: '"new"' } }),
      () => jsonResponse({ message: "Not Found" }, { status: 404 }),
    ]);
    const unchangedResource = `v1 https://api.github.com/repos/example-owner/unchanged/issues?state=open&sort=created&direction=desc&per_page=50`;

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest(
        [
          project("example-owner/unchanged", "2026-09-30T12:00:00Z"),
          project("example-owner/changed", "2026-09-30T11:00:00Z"),
          project("example-owner/gone", "2026-09-30T10:00:00Z"),
        ],
        impl,
        { cache: new Map([[unchangedResource, { etag: '"same"', lastModified: null }]]) },
      ),
    );

    expect(outcome.checks.map((check) => [check.repository, check.notModified])).toEqual([
      ["example-owner/unchanged", true],
      ["example-owner/changed", false],
    ]);
    expect(outcome.issues.map((issue) => issue.repository)).toEqual(["example-owner/changed"]);
    expect(outcome).toMatchObject({ repositoriesScanned: 2, repositoriesFailed: 1 });
  });

  it("does not keep a malformed validator from a 200", async () => {
    const { impl } = queueFetch([
      () => jsonResponse([], { headers: { etag: "unquoted", "last-modified": "pas une date" } }),
    ]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(outcome.checks[0]).toMatchObject({ notModified: false, validator: null });
  });

  it("refuses a 304 to a request that sent no validator: it cannot vouch for stored rows", async () => {
    const { impl } = queueFetch([notModified]);

    await expect(
      createGitHubAdapter().listIssues(
        listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("keeps no check for a repository whose full answer failed normalisation", async () => {
    const { impl } = queueFetch([
      () => jsonResponse([{ ...FICTITIOUS_ISSUE, title: "" }], { headers: { etag: '"x"' } }),
      () => jsonResponse([], { headers: { etag: '"y"' } }),
    ]);

    const outcome = await createGitHubAdapter().listIssues(
      listIssuesRequest(
        [
          project("example-owner/broken", "2026-09-30T12:00:00Z"),
          project("example-owner/fine", "2026-09-30T11:00:00Z"),
        ],
        impl,
      ),
    );

    expect(outcome.checks.map((check) => check.repository)).toEqual(["example-owner/fine"]);
    expect(outcome.repositoriesFailed).toBe(1);
  });

  it("applies the same rules to milestones", async () => {
    const milestonesResource =
      "v1 https://api.github.com/repos/example-owner/example-project/milestones?state=all&sort=due_on&direction=asc&per_page=50";
    const { impl, calls } = queueFetch([notModified]);

    const outcome = await createGitHubAdapter().listMilestones(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl, {
        cache: new Map([[milestonesResource, { etag: '"m"', lastModified: null }]]),
      }),
    );

    expect((calls[0].init?.headers as Record<string, string>)["If-None-Match"]).toBe('"m"');
    expect(outcome.milestones).toEqual([]);
    expect(outcome.checks).toEqual([
      expect.objectContaining({ resource: milestonesResource, notModified: true }),
    ]);
  });
});

/** Fictitious workflow run: no real repository, workflow or branch. */
const FICTITIOUS_RUN = {
  id: 700001,
  name: "CI",
  head_branch: "main",
  status: "completed",
  conclusion: "failure",
  html_url: "https://github.com/example-owner/example-project/actions/runs/700001",
  run_started_at: "2026-09-30T10:00:00Z",
  created_at: "2026-09-30T09:59:00Z",
  updated_at: "2026-09-30T10:04:05Z",
  run_attempt: 2,
  event: "push",
};

describe("createGitHubAdapter — CI runs", () => {
  it("normalises one page of workflow runs and keeps only the displayed fields", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse({
          total_count: 2,
          workflow_runs: [
            { ...FICTITIOUS_RUN, head_commit: { message: "jamais stocké" } },
            { ...FICTITIOUS_RUN, id: 700002, status: "in_progress", conclusion: null },
          ],
        }),
      () => jsonResponse({ jobs: [] }),
    ]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(calls[0].url).toBe(
      "https://api.github.com/repos/example-owner/example-project/actions/runs?per_page=20",
    );
    expect(outcome.repositories).toEqual([
      {
        repository: "example-owner/example-project",
        read: true,
        runs: [
          {
            externalId: "700001",
            repository: "example-owner/example-project",
            workflowName: "CI",
            branch: "main",
            status: "completed",
            conclusion: "failure",
            url: FICTITIOUS_RUN.html_url,
            runAttempt: 2,
            event: "push",
            startedAt: new Date("2026-09-30T10:00:00Z"),
            updatedAt: new Date("2026-09-30T10:04:05Z"),
            jobs: [],
          },
          expect.objectContaining({ externalId: "700002", status: "in_progress", conclusion: null }),
        ],
      },
    ]);
    expect(outcome).toMatchObject({ repositoriesScanned: 1, repositoriesFailed: 0 });
  });

  it("reads an empty run list as read with no run, not as unavailable", async () => {
    const { impl } = queueFetch([() => jsonResponse({ total_count: 0, workflow_runs: [] })]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(outcome.repositories).toEqual([
      { repository: "example-owner/example-project", read: true, runs: [] },
    ]);
  });

  it("falls back to created_at when run_started_at is absent", async () => {
    const { impl } = queueFetch([
      () => jsonResponse({ workflow_runs: [{ ...FICTITIOUS_RUN, run_started_at: undefined }] }),
    ]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(outcome.repositories[0]).toMatchObject({
      read: true,
      runs: [{ startedAt: new Date("2026-09-30T09:59:00Z") }],
    });
  });

  it("reports a 403 and a 404 as unavailable per repository and keeps reading the others", async () => {
    const { impl, calls } = queueFetch([
      () => jsonResponse({ message: "Resource not accessible by personal access token" }, { status: 403 }),
      () => jsonResponse({ message: "Not Found" }, { status: 404 }),
      () => jsonResponse({ workflow_runs: [FICTITIOUS_RUN] }),
      () => jsonResponse({ jobs: [] }),
    ]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest(
        [
          project("example-owner/forbidden", "2026-09-30T12:00:00Z"),
          project("example-owner/gone", "2026-09-30T11:00:00Z"),
          project("example-owner/readable", "2026-09-30T10:00:00Z"),
        ],
        impl,
      ),
    );

    expect(calls).toHaveLength(4);
    expect(calls[3].url).toContain("/actions/runs/700001/jobs");
    expect(outcome.repositories).toEqual([
      { repository: "example-owner/forbidden", read: false, errorCode: "UNAUTHORIZED (HTTP 403)" },
      { repository: "example-owner/gone", read: false, errorCode: "NOT_FOUND (HTTP 404)" },
      expect.objectContaining({ repository: "example-owner/readable", read: true }),
    ]);
    expect(outcome).toMatchObject({ repositoriesScanned: 1, repositoriesFailed: 2 });
  });

  it("does not fail the run when every repository refuses: CI is unavailable, not the sync", async () => {
    const { impl } = queueFetch([() => jsonResponse({}, { status: 403 })]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest([project("example-owner/forbidden", "2026-09-30T12:00:00Z")], impl),
    );

    expect(outcome.repositories).toEqual([
      { repository: "example-owner/forbidden", read: false, errorCode: "UNAUTHORIZED (HTTP 403)" },
    ]);
  });

  it("stops on an exhausted quota instead of hammering the remaining repositories", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse(
          { message: "API rate limit exceeded" },
          { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" } },
        ),
    ]);

    await expect(
      createGitHubAdapter().listCiRuns(
        listIssuesRequest(
          [
            project("example-owner/one", "2026-09-30T10:00:00Z"),
            project("example-owner/two", "2026-09-29T10:00:00Z"),
          ],
          impl,
        ),
      ),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(calls).toHaveLength(1);
  });

  it("reports an unexpected payload shape as unavailable", async () => {
    const { impl } = queueFetch([() => jsonResponse([FICTITIOUS_RUN])]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(outcome.repositories).toEqual([
      {
        repository: "example-owner/example-project",
        read: false,
        errorCode: "INVALID_RESPONSE (HTTP 200)",
      },
    ]);
  });

  it("reports a run without a readable date or link as unavailable rather than storing it", async () => {
    const { impl } = queueFetch([
      () => jsonResponse({ workflow_runs: [{ ...FICTITIOUS_RUN, updated_at: "pas une date" }] }),
      () => jsonResponse({ workflow_runs: [{ ...FICTITIOUS_RUN, html_url: null }] }),
    ]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest(
        [
          project("example-owner/one", "2026-09-30T10:00:00Z"),
          project("example-owner/two", "2026-09-29T10:00:00Z"),
        ],
        impl,
      ),
    );

    expect(outcome.repositories.map((result) => result.read)).toEqual([false, false]);
  });

  it("queries only the bounded selection, most recently pushed first", async () => {
    const { impl, calls } = queueFetch([
      () => jsonResponse({ workflow_runs: [] }),
      () => jsonResponse({ workflow_runs: [] }),
    ]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest(
        [
          project("example-owner/old", "2025-01-01T00:00:00Z"),
          project("example-owner/new", "2026-09-30T10:00:00Z"),
          project("example-owner/mid", "2026-06-01T00:00:00Z"),
        ],
        impl,
        { maxRepositories: 2 },
      ),
    );

    expect(calls.map((call) => call.url)).toEqual([
      expect.stringContaining("/repos/example-owner/new/actions/runs"),
      expect.stringContaining("/repos/example-owner/mid/actions/runs"),
    ]);
    expect(outcome.repositoriesSkipped).toBe(1);
  });

  it("never sends the token in the URL of a CI request", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse({ workflow_runs: [] })]);

    await createGitHubAdapter().listCiRuns(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    expect(calls[0].url).not.toContain("fictitious-token");
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer fictitious-token",
    );
  });
});

describe("createGitHubAdapter — CI jobs (M14-04)", () => {
  it("maps job duration and runner labels for a completed run", async () => {
    const { impl } = queueFetch([
      () => jsonResponse({ workflow_runs: [FICTITIOUS_RUN] }),
      () =>
        jsonResponse({
          jobs: [
            {
              id: 800001,
              name: "test",
              status: "completed",
              conclusion: "success",
              labels: ["ubuntu-latest"],
              run_attempt: 2,
              started_at: "2026-09-30T10:00:00Z",
              completed_at: "2026-09-30T10:01:05Z",
            },
          ],
        }),
    ]);

    const outcome = await createGitHubAdapter().listCiRuns(
      listIssuesRequest([project("example-owner/example-project", "2026-09-30T10:00:00Z")], impl),
    );

    const repositoryResult = outcome.repositories[0] as Extract<
      (typeof outcome.repositories)[number],
      { read: true }
    >;
    expect(repositoryResult.runs[0].jobs).toEqual([
      {
        externalId: "800001",
        runExternalId: "700001",
        repository: "example-owner/example-project",
        name: "test",
        status: "completed",
        conclusion: "success",
        runnerLabels: ["ubuntu-latest"],
        runnerClass: "UBUNTU",
        runnerKind: "SHARED",
        runAttempt: 2,
        startedAt: new Date("2026-09-30T10:00:00Z"),
        completedAt: new Date("2026-09-30T10:01:05Z"),
      },
    ]);
  });
});

describe("createGitHubAdapter — Actions billing (M14-04)", () => {
  it("reads org totals and groups the optional usage report by repository and OS", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse({
          total_minutes_used: 120,
          included_minutes: 100,
          total_paid_minutes_used: 20,
          minutes_used_breakdown: { UBUNTU: 120 },
        }),
      () =>
        jsonResponse({
          usageItems: [
            {
              product: "Actions",
              sku: "Actions Linux",
              unitType: "minutes",
              quantity: 30,
              repositoryName: "acme/api",
              netAmount: 0.24,
              currency: "USD",
            },
            {
              product: "Actions",
              sku: "Actions Linux",
              unitType: "minutes",
              quantity: 10,
              repositoryName: "acme/api",
              netAmount: 0.08,
              currency: "USD",
            },
          ],
        }),
    ]);

    const outcome = await createGitHubAdapter().listCiBilling(
      listIssuesRequest([], impl, { owner: "example-owner" }),
    );

    expect(calls[0].url).toBe(
      "https://api.github.com/orgs/example-owner/settings/billing/actions",
    );
    expect(calls[1].url).toContain("/organizations/example-owner/settings/billing/usage");
    expect(outcome.billing).toMatchObject({
      state: "OK",
      totalMinutesUsed: 120,
      includedMinutes: 100,
      paidMinutesUsed: 20,
      minutesBreakdown: { UBUNTU: 120 },
      currency: "USD",
    });
    expect(outcome.usage).toHaveLength(1);
    expect(outcome.usage[0]).toMatchObject({ repository: "acme/api", os: "UBUNTU", minutes: 40 });
    expect(outcome.usage[0].netAmount).toBeCloseTo(0.32);
  });

  it("stores NOT_AUTHORISED on a 403, without asking for the usage report", async () => {
    const { impl, calls } = queueFetch([
      () => jsonResponse({ message: "Resource not accessible" }, { status: 403 }),
    ]);

    const outcome = await createGitHubAdapter().listCiBilling(
      listIssuesRequest([], impl, { owner: "example-owner" }),
    );

    expect(outcome.billing).toMatchObject({ state: "NOT_AUTHORISED", totalMinutesUsed: null });
    expect(outcome.usage).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("does not request billing without an organisation and stops on a quota", async () => {
    const { impl, calls } = queueFetch([]);
    const noOwner = await createGitHubAdapter().listCiBilling(
      listIssuesRequest([], impl, { owner: null }),
    );
    expect(noOwner.billing).toMatchObject({ state: "NOT_AUTHORISED" });
    expect(calls).toHaveLength(0);

    const limited = queueFetch([() => jsonResponse({ message: "rate" }, { status: 429 })]);
    await expect(
      createGitHubAdapter().listCiBilling(listIssuesRequest([], limited.impl, { owner: "example-owner" })),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});
