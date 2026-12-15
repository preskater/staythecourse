import { describe, expect, it } from "vitest";
import {
  createGitLabAdapter,
  listGitLabDelivery,
  nextPageNumber,
  resolveInstanceBase,
} from "./gitlab";

/** No real GitLab instance and no real token is ever contacted here. */
function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

function queueFetch(handlers: Array<(url: string, init?: RequestInit) => Response>) {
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

const FICTITIOUS_PROJECT = {
  id: 42,
  path_with_namespace: "example-group/example-project",
  web_url: "https://gitlab.example.com/example-group/example-project",
  visibility: "private",
  default_branch: "main",
  star_count: 2,
  forks_count: 1,
  open_issues_count: 4,
  last_activity_at: "2026-09-28T12:00:00Z",
  description: "",
  topics: ["infra"],
};

describe("resolveInstanceBase", () => {
  it("falls back to the public instance when no URL is configured", () => {
    expect(resolveInstanceBase("")).toBe("https://gitlab.com");
  });

  it("normalises a self-hosted URL and drops the trailing slash", () => {
    expect(resolveInstanceBase("https://gitlab.example.com/")).toBe(
      "https://gitlab.example.com",
    );
  });

  it("keeps a sub-path used by some self-hosted instances", () => {
    expect(resolveInstanceBase("https://example.com/gitlab")).toBe(
      "https://example.com/gitlab",
    );
  });

  it("rejects a URL without a scheme", () => {
    expect(() => resolveInstanceBase("gitlab.example.com")).toThrow();
  });
});

describe("createGitLabAdapter — nominal case", () => {
  it("normalises a project from a self-hosted instance", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([FICTITIOUS_PROJECT])]);

    const outcome = await createGitLabAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "https://gitlab.example.com/",
      owner: null,
      fetchImpl: impl,
    });

    expect(calls[0].url).toBe(
      "https://gitlab.example.com/api/v4/projects?per_page=100&page=1&simple=true",
    );
    expect(outcome.projects[0]).toEqual({
      externalId: "42",
      externalUrl: "https://gitlab.example.com/example-group/example-project",
      name: "example-group/example-project",
      visibility: "private",
      metrics: {
        defaultBranch: "main",
        stars: 2,
        forks: 1,
        openIssues: 4,
        lastActivityAt: "2026-09-28T12:00:00Z",
        hasDescription: false,
        topicCount: 1,
      },
    });
  });

  it("falls back to tag_list on instances older than topics, and to unknown without either", async () => {
    const withoutTopics: Record<string, unknown> = { ...FICTITIOUS_PROJECT };
    delete withoutTopics.topics;
    const { impl } = queueFetch([
      () =>
        jsonResponse([
          { ...withoutTopics, tag_list: ["legacy", "infra"] },
          { ...withoutTopics, id: 43, path_with_namespace: "example-group/other", description: undefined },
        ]),
    ]);

    const outcome = await createGitLabAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "https://gitlab.example.com",
      owner: null,
      fetchImpl: impl,
    });

    expect(outcome.projects[0].metrics).toMatchObject({ topicCount: 2 });
    expect(outcome.projects[1].metrics).toMatchObject({ topicCount: null, hasDescription: null });
  });

  it("sends the token in the PRIVATE-TOKEN header, never in the URL", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([])]);

    await createGitLabAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "",
      owner: null,
      fetchImpl: impl,
    });

    expect(calls[0].url).not.toContain("fictitious-token");
    expect((calls[0].init?.headers as Record<string, string>)["PRIVATE-TOKEN"]).toBe(
      "fictitious-token",
    );
  });

  it("lists the projects of a tracked group, including sub-group paths", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([])]);

    await createGitLabAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "https://gitlab.com",
      owner: "parent-group/child-group",
      fetchImpl: impl,
    });

    expect(calls[0].url).toContain("/api/v4/groups/parent-group%2Fchild-group/projects");
  });

  it("follows x-next-page until it disappears", async () => {
    const { impl, calls } = queueFetch([
      () => jsonResponse([FICTITIOUS_PROJECT], { headers: { "x-next-page": "2" } }),
      () => jsonResponse([{ ...FICTITIOUS_PROJECT, id: 43 }], { headers: { "x-next-page": "" } }),
    ]);

    const outcome = await createGitLabAdapter().listProjects({
      token: "fictitious-token",
      instanceUrl: "",
      owner: null,
      fetchImpl: impl,
    });

    expect(outcome.projects.map((project) => project.externalId)).toEqual(["42", "43"]);
    expect(calls).toHaveLength(2);
  });
});

describe("createGitLabAdapter — error cases", () => {
  it("maps a refused token to UNAUTHORIZED and mentions the required scope", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "401 Unauthorized" }, { status: 401 })]);

    await expect(
      createGitLabAdapter().listProjects({
        token: "expired-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("maps an insufficient scope (403) to UNAUTHORIZED", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "Forbidden" }, { status: 403 })]);

    try {
      await createGitLabAdapter().listProjects({
        token: "read-only-without-scope",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      });
      expect.unreachable("the adapter should have thrown");
    } catch (error) {
      expect(error).toMatchObject({ code: "UNAUTHORIZED" });
      expect((error as Error).message).toContain("read_api");
    }
  });

  it("maps a throttle (429) to RATE_LIMITED with the retry delay", async () => {
    const { impl } = queueFetch([
      () => jsonResponse({ message: "Too Many Requests" }, { status: 429, headers: { "retry-after": "30" } }),
    ]);

    await expect(
      createGitLabAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", details: { retryAfterSeconds: 30 } });
  });

  it("maps an unreachable instance to NETWORK", async () => {
    const { impl } = queueFetch([
      () => {
        throw new TypeError("fetch failed");
      },
    ]);

    await expect(
      createGitLabAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "https://gitlab.example.com",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "NETWORK" });
  });

  it("rejects a payload that is not a list of projects", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "unexpected shape" })]);

    await expect(
      createGitLabAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("rejects a project without a usable identity", async () => {
    const { impl } = queueFetch([() => jsonResponse([{ id: 7 }])]);

    await expect(
      createGitLabAdapter().listProjects({
        token: "fictitious-token",
        instanceUrl: "",
        owner: null,
        fetchImpl: impl,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});

const PROJECT = {
  externalId: "42",
  externalUrl: "https://gitlab.example.com/example-group/example-project",
  name: "example-group/example-project",
  visibility: "private",
  metrics: {},
};

const syncedAt = "2026-12-10T12:00:00.000Z";

function syncRequest(fetchImpl: typeof fetch, overrides: Record<string, unknown> = {}) {
  return {
    token: "fictitious-token",
    instanceUrl: "https://gitlab.example.com",
    owner: null,
    projects: [PROJECT],
    fetchImpl,
    ...overrides,
  } as Parameters<ReturnType<typeof createGitLabAdapter>["listIssues"]>[0];
}

const FICTITIOUS_ISSUE = {
  id: 101,
  iid: 7,
  title: "Corriger l'export",
  web_url: "https://gitlab.example.com/example-group/example-project/-/issues/7",
  state: "opened",
  author: { username: "dev-a" },
  assignees: [{ username: "dev-b" }],
  milestone: { title: "v1" },
  user_notes_count: 3,
  labels: ["bug"],
  created_at: "2026-09-01T10:00:00Z",
  updated_at: "2026-09-02T11:00:00Z",
};

const FICTITIOUS_MILESTONE = {
  id: 5,
  iid: 1,
  title: "v1",
  state: "active",
  due_date: "2026-12-31",
  web_url: "https://gitlab.example.com/example-group/example-project/-/milestones/1",
  stats: { total_issues: 4, closed_issues: 1 },
};

describe("GitLab authorised scope", () => {
  it("declares issue and milestone tracking now that the owner authorised them", () => {
    const adapter = createGitLabAdapter();
    expect(adapter.tracksIssues).toBe(true);
    expect(adapter.tracksMilestones).toBe(true);
    expect(adapter.requiredScopes).toEqual(["read_api"]);
  });
});

describe("GitLab issues (M14-03)", () => {
  it("normalises open issues from the selected project, without notes or description", async () => {
    const { impl, calls } = queueFetch([() => jsonResponse([FICTITIOUS_ISSUE])]);

    const outcome = await createGitLabAdapter().listIssues(syncRequest(impl));

    expect(calls[0].url).toBe(
      "https://gitlab.example.com/api/v4/projects/example-group%2Fexample-project/issues?state=opened&scope=all&order_by=created_at&sort=desc&per_page=50",
    );
    expect((calls[0].init?.headers as Record<string, string>)["PRIVATE-TOKEN"]).toBe(
      "fictitious-token",
    );
    expect(outcome.issues[0]).toEqual({
      externalId: "101",
      kind: "ISSUE",
      repository: "example-group/example-project",
      number: 7,
      title: "Corriger l'export",
      url: "https://gitlab.example.com/example-group/example-project/-/issues/7",
      authorLogin: "dev-a",
      assignees: ["dev-b"],
      milestone: "v1",
      commentsCount: 3,
      labels: ["bug"],
      openedAt: new Date("2026-09-01T10:00:00Z"),
      activityAt: new Date("2026-09-02T11:00:00Z"),
    });
    expect(outcome.repositoriesScanned).toBe(1);
  });

  it("records a per-repository refusal but fails the run when every repository is refused", async () => {
    const twoProjects = [PROJECT, { ...PROJECT, externalId: "43", name: "example-group/other" }];
    const partial = queueFetch([
      () => jsonResponse([FICTITIOUS_ISSUE]),
      () => jsonResponse({ message: "Not found" }, { status: 404 }),
    ]);
    const outcome = await createGitLabAdapter().listIssues(
      syncRequest(partial.impl, { projects: twoProjects }),
    );
    expect(outcome.repositoriesFailed).toBe(1);
    expect(outcome.repositoriesScanned).toBe(1);
    expect(outcome.issues).toHaveLength(1);

    const allRefused = queueFetch([() => jsonResponse({ message: "Not found" }, { status: 404 })]);
    await expect(
      createGitLabAdapter().listIssues(syncRequest(allRefused.impl)),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("stops on a revoked token or a quota", async () => {
    for (const status of [401, 429]) {
      const { impl } = queueFetch([() => jsonResponse({ message: "refused" }, { status })]);
      await expect(
        createGitLabAdapter().listIssues(syncRequest(impl)),
      ).rejects.toMatchObject({ code: status === 429 ? "RATE_LIMITED" : "UNAUTHORIZED" });
    }
  });
});

describe("GitLab milestones (M14-03)", () => {
  it("uses the provider stats when present", async () => {
    const { impl } = queueFetch([() => jsonResponse([FICTITIOUS_MILESTONE])]);

    const outcome = await createGitLabAdapter().listMilestones(syncRequest(impl));

    expect(outcome.milestones[0]).toMatchObject({
      externalId: "5",
      number: 1,
      title: "v1",
      state: "active",
      issuesOpen: 3,
      issuesClosed: 1,
      dueOn: new Date("2026-12-31T00:00:00Z"),
    });
  });

  it("falls back to x-total counts on instances without stats", async () => {
    const milestone = { ...FICTITIOUS_MILESTONE };
    delete (milestone as { stats?: unknown }).stats;
    const { impl, calls } = queueFetch([
      () => jsonResponse([milestone]),
      () => jsonResponse([], { headers: { "x-total": "3" } }),
      () => jsonResponse([], { headers: { "x-total": "1" } }),
    ]);

    const outcome = await createGitLabAdapter().listMilestones(syncRequest(impl));

    expect(outcome.milestones[0]).toMatchObject({ issuesOpen: 3, issuesClosed: 1 });
    expect(calls[1].url).toContain("state=opened&milestone=v1&per_page=1");
    expect(calls[2].url).toContain("state=closed&milestone=v1&per_page=1");
  });
});

describe("GitLab pipelines (M14-03)", () => {
  it("maps a pipeline to the CI run shape", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse([
          {
            id: 900,
            status: "success",
            source: "push",
            ref: "main",
            created_at: "2026-12-10T09:00:00Z",
            updated_at: "2026-12-10T09:05:00Z",
            web_url: "https://gitlab.example.com/example-group/example-project/-/pipelines/900",
          },
        ]),
    ]);

    const outcome = await createGitLabAdapter().listCiRuns(syncRequest(impl));

    expect(calls[0].url).toContain("/pipelines?per_page=20&order_by=updated_at&sort=desc");
    expect(outcome.repositories[0]).toMatchObject({
      read: true,
      runs: [
        {
          externalId: "900",
          workflowName: "push",
          branch: "main",
          status: "completed",
          conclusion: "success",
          startedAt: new Date("2026-12-10T09:00:00Z"),
        },
      ],
    });
  });

  it("marks a refused repository unavailable without failing the run", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "Forbidden" }, { status: 403 })]);

    const outcome = await createGitLabAdapter().listCiRuns(syncRequest(impl));

    expect(outcome.repositories[0]).toMatchObject({ read: false });
    expect(outcome.repositoriesFailed).toBe(1);
  });
});

describe("GitLab delivery (M14-03)", () => {
  const mr = {
    id: 55,
    iid: 12,
    title: "Ajoute l'export",
    web_url: "https://gitlab.example.com/example-group/example-project/-/merge_requests/12",
    author: { username: "dev-a" },
    state: "merged",
    draft: false,
    target_branch: "main",
    source_branch: "feature/export",
    changes_count: "1000+",
    user_notes_count: 4,
    created_at: "2026-11-01T09:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    closed_at: "2026-12-01T10:00:00Z",
    merged_at: "2026-12-01T10:00:00Z",
  };

  function deliveryHandlers(overrides: Partial<Record<"commits" | "approvals" | "closing" | "timelogs" | "deployments" | "mrs", () => Response>> = {}) {
    return [
      overrides.mrs ?? (() => jsonResponse([mr], { headers: { "x-next-page": "" } })),
      overrides.deployments ??
        (() =>
          jsonResponse([
            {
              id: 400,
              sha: "sha1",
              status: "success",
              created_at: "2026-12-01T11:00:00Z",
              updated_at: "2026-12-01T11:05:00Z",
              environment: { name: "production" },
            },
          ])),
      overrides.commits ?? (() => jsonResponse([{ id: "sha1", committed_date: "2026-11-02T09:00:00Z" }], { headers: { "x-total": "1" } })),
      overrides.approvals ??
        (() =>
          jsonResponse({
            approved_by: [{ user: { id: 7, username: "dev-b" }, approved_at: "2026-11-03T09:00:00Z" }],
          })),
      overrides.closing ??
        (() =>
          jsonResponse([
            {
              iid: 7,
              web_url: "https://gitlab.example.com/example-group/example-project/-/issues/7",
              references: { full: "example-group/example-project#7" },
            },
          ])),
      overrides.timelogs ??
        (() =>
          jsonResponse([
            { id: 300, user_id: 7, spent_at: "2026-12-01", time_spent: 3600, summary: "secret note" },
          ])),
    ];
  }

  const run = async (handlers: ReturnType<typeof deliveryHandlers>) => {
    const { impl, calls } = queueFetch(handlers);
    const outcome = await listGitLabDelivery(syncRequest(impl), new Date(syncedAt));
    return { outcome, calls };
  };

  it("maps merge requests, children and timelogs without reading diffs or free text", async () => {
    const { outcome, calls } = await run(deliveryHandlers());

    expect(outcome.repositories[0]).toMatchObject({
      read: true,
      windowTruncated: false,
      releases: [],
    });
    const [pullRequest] = (outcome.repositories[0] as Extract<typeof outcome.repositories[0], { read: true }>).pullRequests;
    expect(pullRequest).toMatchObject({
      externalId: "55",
      number: 12,
      title: "Ajoute l'export",
      state: "MERGED",
      additions: null,
      deletions: null,
      changedFiles: 1000,
      commitsCount: 1,
      commentsCount: 4,
      reviewsCount: 1,
      childrenTruncated: false,
    });
    expect(pullRequest.reviews).toEqual([
      {
        externalId: "12:approval:7",
        authorLogin: "dev-b",
        state: "APPROVED",
        submittedAt: new Date("2026-11-03T09:00:00Z"),
      },
    ]);
    expect(pullRequest.commits).toEqual([
      { sha: "sha1", authorLogin: null, committedAt: new Date("2026-11-02T09:00:00Z") },
    ]);
    expect(pullRequest.issueLinks).toEqual([
      {
        repository: "example-group/example-project",
        issueNumber: 7,
        url: "https://gitlab.example.com/example-group/example-project/-/issues/7",
      },
    ]);
    const [timeEntry] = (outcome.repositories[0] as Extract<typeof outcome.repositories[0], { read: true }>).timeEntries;
    expect(timeEntry).toEqual({
      externalId: "300",
      repository: "example-group/example-project",
      mergeRequestNumber: 12,
      userExternalId: "7",
      spentAt: new Date("2026-12-01T00:00:00Z"),
      seconds: 3600,
    });
    expect(JSON.stringify(outcome)).not.toContain("secret note");
    expect(calls.map((call) => call.url).join("\n")).not.toMatch(/\/changes|\/diffs|\/notes|\/discussions/);
  });

  it("filters out merge requests updated before the 90-day window", async () => {
    const old = { ...mr, id: 56, iid: 13, updated_at: "2025-01-01T10:00:00Z" };
    const { outcome } = await run([
      () => jsonResponse([old], { headers: { "x-next-page": "" } }),
      () => jsonResponse([]),
    ]);

    expect(outcome.repositories[0]).toMatchObject({ read: true, pullRequests: [] });
    expect(outcome.windowStart).toEqual(new Date("2026-09-11T12:00:00.000Z"));
  });

  it("marks missing children as truncated while keeping the merge request", async () => {
    const { outcome } = await run(
      deliveryHandlers({
        approvals: () => jsonResponse({ message: "Forbidden" }, { status: 403 }),
      }),
    );
    const [pullRequest] = (outcome.repositories[0] as Extract<typeof outcome.repositories[0], { read: true }>).pullRequests;
    expect(pullRequest).toMatchObject({ reviewsCount: 0, childrenTruncated: true });
  });

  it("fails the run on a quota and records a per-repository refusal on 404", async () => {
    const limited = queueFetch([() => jsonResponse({ message: "rate" }, { status: 429 })]);
    await expect(
      listGitLabDelivery(syncRequest(limited.impl), new Date(syncedAt)),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });

    const refused = queueFetch([() => jsonResponse({ message: "missing" }, { status: 404 })]);
    const outcome = await listGitLabDelivery(syncRequest(refused.impl), new Date(syncedAt));
    expect(outcome.repositories[0]).toMatchObject({ read: false });
  });
});

describe("nextPageNumber", () => {
  it("returns null without a header", () => {
    expect(nextPageNumber(null)).toBeNull();
  });

  it("returns null for an empty header, which marks the last page", () => {
    expect(nextPageNumber("")).toBeNull();
  });

  it("returns the next page number", () => {
    expect(nextPageNumber("3")).toBe(3);
  });

  it("ignores a non-numeric header", () => {
    expect(nextPageNumber("later")).toBeNull();
  });
});

describe("GitLab jobs (M14-05)", () => {
  it("maps job duration and runner class/kind for a completed pipeline", async () => {
    const { impl, calls } = queueFetch([
      () =>
        jsonResponse([
          {
            id: 900,
            status: "success",
            source: "push",
            ref: "main",
            created_at: "2026-12-10T09:00:00Z",
            updated_at: "2026-12-10T09:05:00Z",
            web_url: "https://gitlab.example.com/example-group/example-project/-/pipelines/900",
          },
        ]),
      () =>
        jsonResponse({
          jobs: [
            {
              id: 8001,
              name: "test",
              status: "success",
              tag_list: ["docker"],
              started_at: "2026-12-10T09:00:00Z",
              finished_at: "2026-12-10T09:01:05Z",
              runner: { description: "shared-linux", is_shared: true },
            },
            {
              id: 8002,
              name: "deploy",
              status: "failed",
              tag_list: ["self-hosted"],
              started_at: "2026-12-10T09:02:00Z",
              finished_at: "2026-12-10T09:03:00Z",
              runner: { description: "build-runner", is_shared: false },
            },
          ],
        }),
    ]);

    const outcome = await createGitLabAdapter().listCiRuns(syncRequest(impl));
    expect(calls[1].url).toContain("/pipelines/900/jobs?per_page=100");

    const repositoryResult = outcome.repositories[0] as Extract<
      (typeof outcome.repositories)[number],
      { read: true }
    >;
    expect(repositoryResult.runs[0].jobs).toEqual([
      {
        externalId: "8001",
        runExternalId: "900",
        repository: "example-group/example-project",
        name: "test",
        status: "success",
        conclusion: "success",
        runnerLabels: ["docker"],
        runnerClass: "shared-linux",
        runnerKind: "SHARED",
        runAttempt: 1,
        startedAt: new Date("2026-12-10T09:00:00Z"),
        completedAt: new Date("2026-12-10T09:01:05Z"),
      },
      expect.objectContaining({
        externalId: "8002",
        runnerClass: "build-runner",
        runnerKind: "SELF_HOSTED",
        conclusion: "failed",
      }),
    ]);
  });
});

describe("GitLab quota (M14-05)", () => {
  it("reads the namespace usage quota and keeps purchased minutes", async () => {
    const { impl, calls } = queueFetch([
      () => jsonResponse({ minutes_used: 120, purchased_minutes: 200 }),
    ]);

    const outcome = await createGitLabAdapter().listCiQuota(
      syncRequest(impl, { owner: "example-group" }),
    );

    expect(calls[0].url).toBe(
      "https://gitlab.example.com/api/v4/namespaces/example-group/usage_quota",
    );
    expect(outcome.quota).toMatchObject({
      state: "OK",
      minutesUsed: 120,
      purchasedMinutes: 200,
      currency: "USD",
    });
  });

  it("stores NOT_AUTHORISED without an owner or on a 403/404", async () => {
    const { impl, calls } = queueFetch([]);
    const noOwner = await createGitLabAdapter().listCiQuota(syncRequest(impl, { owner: null }));
    expect(noOwner.quota).toMatchObject({ state: "NOT_AUTHORISED", minutesUsed: null });
    expect(calls).toHaveLength(0);

    for (const status of [403, 404]) {
      const refused = queueFetch([() => jsonResponse({ message: "refused" }, { status })]);
      const outcome = await createGitLabAdapter().listCiQuota(
        syncRequest(refused.impl, { owner: "example-group" }),
      );
      expect(outcome.quota).toMatchObject({ state: "NOT_AUTHORISED" });
    }
  });

  it("stops on a quota error from GitLab", async () => {
    const { impl } = queueFetch([() => jsonResponse({ message: "rate" }, { status: 429 })]);
    await expect(
      createGitLabAdapter().listCiQuota(syncRequest(impl, { owner: "example-group" })),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});
