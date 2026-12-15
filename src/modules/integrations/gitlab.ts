import {
  assertIssueShape,
  assertMilestoneShape,
  assertProjectShape,
  descriptionPresence,
  parseProviderInstant,
  parseRetryAfterSeconds,
  ProviderError,
  requestJson,
  requestJsonConditional,
  type CiBillingOutcome,
  type CiQuotaOutcome,
  type CiRepositoryResult,
  type CiSyncOutcome,
  type DeliveryRepositoryResult,
  type DeliverySyncOutcome,
  type IntegrationAdapter,
  type IssueSyncRequest,
  type IssueSyncOutcome,
  type MilestoneSyncOutcome,
  type ResourceCheck,
  type SyncRequest,
} from "./adapter";
import { cacheResourceKey } from "./cache";
import type {
  ProviderCiJob,
  ProviderCiRun,
  ProviderDeployment,
  ProviderIssue,
  ProviderMilestone,
  ProviderProject,
  ProviderPullRequest,
  ProviderTimeEntry,
  SyncOutcome,
} from "./domain";
import { DEFAULT_MAX_REPOSITORIES, selectRepositoriesToScan } from "./github";

/**
 * GitLab adapter (read-only), usable against gitlab.com or a self-hosted instance.
 *
 * Authorised scope, per connection, recorded here because this file is the only
 * place that decides what is read:
 * - project metadata;
 * - open issues and every milestone (titles, labels, dates, counters);
 * - merge requests updated within the 90-day delivery window (titles, branches,
 *   states, counters), their commits (SHA and date), approvals (approver username and
 *   instant), closing-issue references, and their timelogs (provider user id, minutes,
 *   spent date);
 * - pipelines (source, ref, status, timestamps) and deployments (environment, SHA,
 *   status).
 *
 * Never read: descriptions, discussions, notes, commit messages, diffs, pipeline logs
 * or artifacts. The token needs `read_api` and nothing else. Reads are restricted to
 * the projects returned by the same run's `listProjects`, bounded like GitHub: a
 * project left out by the bound is reported as skipped, never as empty.
 */
const PUBLIC_INSTANCE = "https://gitlab.com";
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_ISSUE_PAGE_SIZE = 50;
const DEFAULT_MILESTONE_PAGE_SIZE = 50;
const DEFAULT_CI_PAGE_SIZE = 20;
const DEFAULT_DELIVERY_PAGE_SIZE = 50;
const DELIVERY_WINDOW_DAYS = 90;
const MAX_JOB_RUNS_PER_REPOSITORY = 5;
const DAY_MS = 86_400_000;

type Json = Record<string, unknown>;

type GitLabProject = {
  id?: unknown;
  path_with_namespace?: unknown;
  web_url?: unknown;
  visibility?: unknown;
  default_branch?: unknown;
  star_count?: unknown;
  forks_count?: unknown;
  open_issues_count?: unknown;
  last_activity_at?: unknown;
  description?: unknown;
  topics?: unknown;
  /** Older instances (before 14.5) name the topics this way. */
  tag_list?: unknown;
};

function invalid(what: string): ProviderError {
  return new ProviderError("INVALID_RESPONSE", `Réponse GitLab inattendue (${what}).`);
}

function object(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(what);
  return value as Json;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalid(what);
  return value;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw invalid(what);
  return value;
}

function instant(value: unknown, what: string): Date {
  try {
    return parseProviderInstant(value, "GITLAB");
  } catch {
    throw invalid(what);
  }
}

function optionalInstant(value: unknown): Date | null {
  return value === null || value === undefined ? null : instant(value, "date");
}

function dateOnly(value: unknown, what: string): Date {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(what);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) throw invalid(what);
  return parsed;
}

function username(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  return optionalText((value as Json).username);
}

function providerUserId(value: unknown): string | null {
  const id = (value as Json).id;
  return typeof id === "number" ? String(id) : typeof id === "string" ? id : null;
}

function listLength(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** `changes_count` is a number or a lower bound such as `"1000+"`. */
function changesCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string") {
    const match = /^(\d+)/.exec(value);
    if (match) return Number(match[1]);
  }
  return null;
}

function headerTotal(response: Response, header: string): number | null {
  const parsed = Number(response.headers.get(header));
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** Normalises the configured instance URL, falling back to gitlab.com. */
export function resolveInstanceBase(instanceUrl: string): string {
  const trimmed = instanceUrl.trim().replace(/\/+$/, "");

  if (trimmed === "") {
    return PUBLIC_INSTANCE;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProviderError(
      "INVALID_RESPONSE",
      "L'URL de l'instance GitLab est invalide.",
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ProviderError(
      "INVALID_RESPONSE",
      "L'URL de l'instance GitLab doit utiliser http ou https.",
    );
  }

  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

/** `x-next-page` is empty on the last page. */
export function nextPageNumber(header: string | null): number | null {
  if (!header) {
    return null;
  }

  const page = Number(header);
  return Number.isInteger(page) && page > 0 ? page : null;
}

export function classifyGitLabError(response: Response): ProviderError {
  const status = response.status;

  if (status === 401 || status === 403) {
    return new ProviderError(
      "UNAUTHORIZED",
      "Jeton GitLab refusé ou permissions insuffisantes (scope read_api requis).",
      { status },
    );
  }

  if (status === 404) {
    return new ProviderError(
      "NOT_FOUND",
      "Groupe GitLab introuvable sur cette instance.",
      { status },
    );
  }

  if (status === 429) {
    return new ProviderError("RATE_LIMITED", "Quota GitLab atteint.", {
      status,
      retryAfterSeconds: parseRetryAfterSeconds(response),
    });
  }

  return new ProviderError("HTTP_ERROR", "Erreur GitLab.", { status });
}

export function normaliseGitLabProject(project: GitLabProject): ProviderProject {
  const normalised: ProviderProject = {
    externalId: String(project.id ?? ""),
    externalUrl: typeof project.web_url === "string" ? project.web_url : "",
    name:
      typeof project.path_with_namespace === "string"
        ? project.path_with_namespace
        : "",
    visibility: typeof project.visibility === "string" ? project.visibility : null,
    metrics: {
      defaultBranch: project.default_branch ?? null,
      stars: typeof project.star_count === "number" ? project.star_count : null,
      forks: typeof project.forks_count === "number" ? project.forks_count : null,
      openIssues:
        typeof project.open_issues_count === "number"
          ? project.open_issues_count
          : null,
      lastActivityAt: project.last_activity_at ?? null,
      // Repository hygiene (DA-05): presence only, never the text itself.
      hasDescription: descriptionPresence(project.description),
      topicCount: Array.isArray(project.topics)
        ? project.topics.length
        : Array.isArray(project.tag_list)
          ? project.tag_list.length
          : null,
    },
  };

  assertProjectShape(normalised, "GITLAB");
  return normalised;
}

export function normaliseGitLabIssue(raw: unknown, repository: string): ProviderIssue {
  const issue = object(raw, "issue");
  const milestone =
    typeof issue.milestone === "object" && issue.milestone !== null
      ? optionalText((issue.milestone as Json).title)
      : null;
  const normalised: ProviderIssue = {
    externalId: String(count(issue.id, "issue id")),
    kind: "ISSUE",
    repository,
    number: count(issue.iid, "issue iid"),
    title: text(issue.title, "issue title"),
    url: text(issue.web_url, "issue url"),
    authorLogin: username(issue.author),
    assignees: Array.isArray(issue.assignees)
      ? issue.assignees.map(username).filter((login): login is string => login !== null)
      : [],
    milestone,
    commentsCount: count(issue.user_notes_count, "issue comments"),
    labels: listLength(issue.labels),
    openedAt: instant(issue.created_at, "issue created_at"),
    activityAt: instant(issue.updated_at, "issue updated_at"),
  };

  assertIssueShape(normalised, "GITLAB");
  return normalised;
}

function milestoneStats(raw: unknown): { open: number; closed: number } | null {
  const milestone = object(raw, "milestone");
  const stats = milestone.stats;
  if (typeof stats !== "object" || stats === null) return null;

  const total = (stats as Json).total_issues;
  const closed = (stats as Json).closed_issues;
  if (typeof total !== "number" || typeof closed !== "number" || total < 0 || closed < 0) {
    return null;
  }

  return { open: Math.max(0, total - closed), closed };
}

export function normaliseGitLabMilestone(
  raw: unknown,
  repository: string,
  counts: { open: number; closed: number },
): ProviderMilestone {
  const milestone = object(raw, "milestone");
  const normalised: ProviderMilestone = {
    externalId: String(count(milestone.id, "milestone id")),
    repository,
    number: count(milestone.iid, "milestone iid"),
    title: text(milestone.title, "milestone title"),
    state: text(milestone.state, "milestone state"),
    dueOn:
      milestone.due_date === null || milestone.due_date === undefined
        ? null
        : dateOnly(milestone.due_date, "milestone due date"),
    issuesOpen: counts.open,
    issuesClosed: counts.closed,
    url: text(milestone.web_url, "milestone url"),
  };

  assertMilestoneShape(normalised, "GITLAB");
  return normalised;
}

function pipelineStatus(raw: string): { status: string; conclusion: string | null } {
  if (raw === "running") return { status: "in_progress", conclusion: null };
  if (raw === "success" || raw === "failed" || raw === "canceled" || raw === "skipped") {
    return { status: "completed", conclusion: raw };
  }
  return { status: "queued", conclusion: null };
}

export function normaliseGitLabPipeline(raw: unknown, repository: string): ProviderCiRun {
  const pipeline = object(raw, "pipeline");
  const mapped = pipelineStatus(text(pipeline.status, "pipeline status"));

  return {
    externalId: String(count(pipeline.id, "pipeline id")),
    repository,
    workflowName: optionalText(pipeline.source) ?? "pipeline",
    branch: optionalText(pipeline.ref),
    status: mapped.status,
    conclusion: mapped.conclusion,
    url: text(pipeline.web_url, "pipeline url"),
    runAttempt: 1,
    event: null,
    startedAt: instant(pipeline.created_at, "pipeline created_at"),
    updatedAt: instant(pipeline.updated_at, "pipeline updated_at"),
  };
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function currentMonthPeriod(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

export function normaliseGitLabJob(
  raw: unknown,
  runExternalId: string,
  repository: string,
): ProviderCiJob {
  const job = object(raw, "job");
  const runner =
    typeof job.runner === "object" && job.runner !== null ? (job.runner as Json) : null;
  const status = text(job.status, "job status");
  const runnerClass = runner
    ? optionalText(runner.description) ?? optionalText(runner.runner_type)
    : null;
  const runnerKind = runner
    ? runner.is_shared === true
      ? "SHARED"
      : "SELF_HOSTED"
    : null;

  return {
    externalId: String(count(job.id, "job id")),
    runExternalId,
    repository,
    name: text(job.name, "job name"),
    status,
    conclusion:
      status === "success" || status === "failed" || status === "canceled" || status === "skipped"
        ? status
        : null,
    runnerLabels: listLength(job.tag_list),
    runnerClass,
    runnerKind,
    runAttempt: 1,
    startedAt: optionalInstant(job.started_at),
    completedAt: optionalInstant(job.finished_at),
  };
}

export function normaliseGitLabDeployment(raw: unknown, repository: string): ProviderDeployment {
  const deployment = object(raw, "deployment");
  const environment = object(deployment.environment, "deployment environment");

  return {
    externalId: String(count(deployment.id, "deployment id")),
    repository,
    environment: text(environment.name, "deployment environment name"),
    sha: text(deployment.sha, "deployment sha"),
    state: optionalText(deployment.status),
    deployedAt: instant(deployment.created_at, "deployment created_at"),
    statusUpdatedAt: optionalInstant(deployment.updated_at),
  };
}

export function normaliseGitLabTimeEntry(
  raw: unknown,
  repository: string,
  mergeRequestNumber: number,
): ProviderTimeEntry {
  const entry = object(raw, "timelog");
  const userId = entry.user_id;
  if (typeof userId !== "number" && typeof userId !== "string") throw invalid("timelog user");

  // The timelog's free-text summary is deliberately never read.
  return {
    externalId: String(count(entry.id, "timelog id")),
    repository,
    mergeRequestNumber,
    userExternalId: String(userId),
    spentAt: dateOnly(entry.spent_at, "timelog spent_at"),
    seconds: count(entry.time_spent, "timelog seconds"),
  };
}

function mergeRequestState(value: unknown): string {
  const state = text(value, "merge request state");
  switch (state) {
    case "opened":
      return "OPEN";
    case "merged":
      return "MERGED";
    case "closed":
      return "CLOSED";
    case "locked":
      return "LOCKED";
    default:
      return state.toUpperCase();
  }
}

function approvedReviews(raw: unknown, mergeRequestNumber: number) {
  const body = object(raw, "approvals");
  const approvedBy = Array.isArray(body.approved_by) ? body.approved_by : [];

  return approvedBy.flatMap((entry) => {
    const candidate = object(entry, "approval");
    const user = typeof candidate.user === "object" && candidate.user !== null ? candidate.user : candidate;
    const id = providerUserId(user);
    if (!id) return [];

    return [
      {
        externalId: `${mergeRequestNumber}:approval:${id}`,
        authorLogin: username(user),
        state: "APPROVED",
        submittedAt: optionalInstant(candidate.approved_at ?? (user as Json).approved_at),
      },
    ];
  });
}

function closingIssues(raw: unknown, repository: string) {
  const body = Array.isArray(raw) ? raw : [];

  return body.flatMap((entry) => {
    const issue = object(entry, "closing issue");
    const reference = optionalText(
      typeof issue.references === "object" && issue.references !== null
        ? (issue.references as Json).full
        : null,
    );
    const hash = reference ? reference.lastIndexOf("#") : -1;
    const issueRepository = hash > 0 && reference ? reference.slice(0, hash) : repository;

    return [
      {
        repository: issueRepository,
        issueNumber: count(issue.iid, "closing issue iid"),
        url: text(issue.web_url, "closing issue url"),
      },
    ];
  });
}

/**
 * Reads one optional child list of a merge request. A refusal (404/403 from a tier or
 * an older instance) leaves the merge request in place, marked truncated; a quota or
 * a revoked token stops the run.
 */
async function optionalList(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ items: unknown[]; response: Response } | null> {
  try {
    const { data, response } = await requestJson<unknown>({
      url,
      headers,
      fetchImpl,
      signal,
      classifyError: classifyGitLabError,
    });
    if (!Array.isArray(data)) throw invalid("list");
    return { items: data, response };
  } catch (error) {
    if (
      error instanceof ProviderError &&
      (error.code === "RATE_LIMITED" ||
        (error.code === "UNAUTHORIZED" && error.details.status === 401))
    ) {
      throw error;
    }
    return null;
  }
}

async function optionalObject(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown | null> {
  try {
    const { data } = await requestJson<unknown>({
      url,
      headers,
      fetchImpl,
      signal,
      classifyError: classifyGitLabError,
    });
    return data;
  } catch (error) {
    if (
      error instanceof ProviderError &&
      (error.code === "RATE_LIMITED" ||
        (error.code === "UNAUTHORIZED" && error.details.status === 401))
    ) {
      throw error;
    }
    return null;
  }
}

async function milestoneCounts(
  base: string,
  repository: string,
  title: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ open: number; closed: number }> {
  const read = async (state: "opened" | "closed"): Promise<number> => {
    const url = `${base}/api/v4/projects/${encodeURIComponent(repository)}/issues?state=${state}&milestone=${encodeURIComponent(title)}&per_page=1`;
    const { response } = await requestJson<unknown>({
      url,
      headers,
      fetchImpl,
      signal,
      classifyError: classifyGitLabError,
    });
    const total = headerTotal(response, "x-total");
    if (total === null) throw invalid("milestone issue count");
    return total;
  };

  const [open, closed] = await Promise.all([read("opened"), read("closed")]);
  return { open, closed };
}

export function createGitLabAdapter(): IntegrationAdapter {
  return {
    provider: "GITLAB",
    requiredScopes: ["read_api"],
    // Authorised with the owner (M14-03): issue and milestone metadata only, never
    // descriptions, discussions or notes.
    tracksIssues: true,
    tracksMilestones: true,

    async listProjects(request: SyncRequest): Promise<SyncOutcome> {
      const fetchImpl = request.fetchImpl ?? fetch;
      const pageSize = request.pageSize ?? DEFAULT_PAGE_SIZE;
      const maxPages = request.maxPages ?? DEFAULT_MAX_PAGES;
      const base = resolveInstanceBase(request.instanceUrl);
      const headers: Record<string, string> = {
        Accept: "application/json",
        // GitLab accepts a personal, project or group access token here.
        "PRIVATE-TOKEN": request.token,
      };

      const path = request.owner
        ? `/api/v4/groups/${encodeURIComponent(request.owner)}/projects`
        : "/api/v4/projects";

      const projects: ProviderProject[] = [];
      let page = 1;

      while (page <= maxPages) {
        const url = `${base}${path}?per_page=${pageSize}&page=${page}&simple=true`;

        const { data, response } = await requestJson<unknown>({
          url,
          headers,
          fetchImpl,
          signal: request.signal,
          classifyError: classifyGitLabError,
        });

        if (!Array.isArray(data)) {
          throw new ProviderError(
            "INVALID_RESPONSE",
            "GitLab n'a pas renvoyé une liste de projets.",
            { status: response.status },
          );
        }

        for (const project of data as GitLabProject[]) {
          projects.push(normaliseGitLabProject(project));
        }

        const next = nextPageNumber(response.headers.get("x-next-page"));
        if (next === null || next > maxPages) {
          break;
        }
        page = next;
      }

      return { projects, fetchedAt: new Date() };
    },

    async listIssues(request: IssueSyncRequest): Promise<IssueSyncOutcome> {
      const fetchImpl = request.fetchImpl ?? fetch;
      const pageSize = request.pageSize ?? DEFAULT_ISSUE_PAGE_SIZE;
      const maxRepositories = request.maxRepositories ?? DEFAULT_MAX_REPOSITORIES;
      const base = resolveInstanceBase(request.instanceUrl);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "PRIVATE-TOKEN": request.token,
      };
      const { repositories, skipped } = selectRepositoriesToScan(
        request.projects,
        maxRepositories,
      );

      const issues: ProviderIssue[] = [];
      const checks: ResourceCheck[] = [];
      let scanned = 0;
      let failed = 0;
      let lastError: ProviderError | null = null;

      for (const repository of repositories) {
        try {
          const url = `${base}/api/v4/projects/${encodeURIComponent(repository)}/issues?state=opened&scope=all&order_by=created_at&sort=desc&per_page=${pageSize}`;
          const resource = cacheResourceKey(url);
          const answer = await requestJsonConditional<unknown>({
            url,
            headers,
            fetchImpl,
            signal: request.signal,
            classifyError: classifyGitLabError,
            validator: request.cache?.get(resource),
          });

          if (answer.notModified) {
            checks.push({ resource, repository, notModified: true, validator: null });
            scanned += 1;
            continue;
          }

          if (!Array.isArray(answer.data)) throw invalid("issues");

          issues.push(
            ...(answer.data as unknown[]).map((raw) => normaliseGitLabIssue(raw, repository)),
          );
          checks.push({ resource, repository, notModified: false, validator: answer.validator });
          scanned += 1;
        } catch (error) {
          if (
            error instanceof ProviderError &&
            (error.code === "RATE_LIMITED" || error.code === "UNAUTHORIZED")
          ) {
            throw error;
          }
          if (!(error instanceof ProviderError)) throw error;

          failed += 1;
          lastError = error;
        }
      }

      if (repositories.length > 0 && scanned === 0 && lastError) throw lastError;

      return {
        supported: true,
        issues,
        checks,
        fetchedAt: new Date(),
        repositoriesScanned: scanned,
        repositoriesSkipped: skipped,
        repositoriesFailed: failed,
      };
    },

    async listMilestones(request: IssueSyncRequest): Promise<MilestoneSyncOutcome> {
      const fetchImpl = request.fetchImpl ?? fetch;
      const pageSize = request.pageSize ?? DEFAULT_MILESTONE_PAGE_SIZE;
      const maxRepositories = request.maxRepositories ?? DEFAULT_MAX_REPOSITORIES;
      const base = resolveInstanceBase(request.instanceUrl);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "PRIVATE-TOKEN": request.token,
      };
      const { repositories, skipped } = selectRepositoriesToScan(
        request.projects,
        maxRepositories,
      );

      const milestones: ProviderMilestone[] = [];
      const checks: ResourceCheck[] = [];
      let scanned = 0;
      let failed = 0;
      let lastError: ProviderError | null = null;

      for (const repository of repositories) {
        try {
          const url = `${base}/api/v4/projects/${encodeURIComponent(repository)}/milestones?state=all&per_page=${pageSize}`;
          const resource = cacheResourceKey(url);
          const answer = await requestJsonConditional<unknown>({
            url,
            headers,
            fetchImpl,
            signal: request.signal,
            classifyError: classifyGitLabError,
            validator: request.cache?.get(resource),
          });

          if (answer.notModified) {
            checks.push({ resource, repository, notModified: true, validator: null });
            scanned += 1;
            continue;
          }

          if (!Array.isArray(answer.data)) throw invalid("milestones");

          for (const raw of answer.data as unknown[]) {
            const stats = milestoneStats(raw);
            const counts =
              stats ??
              (await milestoneCounts(
                base,
                repository,
                text(object(raw, "milestone").title, "milestone title"),
                headers,
                fetchImpl,
                request.signal,
              ));
            milestones.push(normaliseGitLabMilestone(raw, repository, counts));
          }
          checks.push({ resource, repository, notModified: false, validator: answer.validator });
          scanned += 1;
        } catch (error) {
          if (
            error instanceof ProviderError &&
            (error.code === "RATE_LIMITED" || error.code === "UNAUTHORIZED")
          ) {
            throw error;
          }
          if (!(error instanceof ProviderError)) throw error;

          failed += 1;
          lastError = error;
        }
      }

      if (repositories.length > 0 && scanned === 0 && lastError) throw lastError;

      return {
        supported: true,
        milestones,
        checks,
        fetchedAt: new Date(),
        repositoriesScanned: scanned,
        repositoriesSkipped: skipped,
        repositoriesFailed: failed,
      };
    },

    async listCiRuns(request: IssueSyncRequest): Promise<CiSyncOutcome> {
      const fetchImpl = request.fetchImpl ?? fetch;
      const pageSize = request.pageSize ?? DEFAULT_CI_PAGE_SIZE;
      const maxRepositories = request.maxRepositories ?? DEFAULT_MAX_REPOSITORIES;
      const base = resolveInstanceBase(request.instanceUrl);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "PRIVATE-TOKEN": request.token,
      };
      const { repositories, skipped } = selectRepositoriesToScan(
        request.projects,
        maxRepositories,
      );
      const results: CiRepositoryResult[] = [];

      for (const repository of repositories) {
        try {
          const url = `${base}/api/v4/projects/${encodeURIComponent(repository)}/pipelines?per_page=${pageSize}&order_by=updated_at&sort=desc`;
          const { data } = await requestJson<unknown>({
            url,
            headers,
            fetchImpl,
            signal: request.signal,
            classifyError: classifyGitLabError,
          });
          if (!Array.isArray(data)) throw invalid("pipelines");

          const runs = (data as unknown[]).map((raw) =>
            normaliseGitLabPipeline(raw, repository),
          );

          // Jobs are read for a bounded set of completed pipelines; a refusal leaves
          // `jobs` undefined, which means unknown, never jobless.
          for (const run of runs
            .filter((candidate) => candidate.status === "completed")
            .slice(0, MAX_JOB_RUNS_PER_REPOSITORY)) {
            try {
              const { data: jobData } = await requestJson<unknown>({
                url: `${base}/api/v4/projects/${encodeURIComponent(repository)}/pipelines/${run.externalId}/jobs?per_page=100`,
                headers,
                fetchImpl,
                signal: request.signal,
                classifyError: classifyGitLabError,
              });
              const jobs =
                typeof jobData === "object" && jobData !== null
                  ? (jobData as Json).jobs
                  : undefined;
              if (!Array.isArray(jobs)) throw invalid("jobs");
              run.jobs = (jobs as unknown[]).map((raw) =>
                normaliseGitLabJob(raw, run.externalId, repository),
              );
            } catch (error) {
              if (
                error instanceof ProviderError &&
                (error.code === "RATE_LIMITED" || error.code === "UNAUTHORIZED")
              ) {
                throw error;
              }
            }
          }

          results.push({ repository, read: true, runs });
        } catch (error) {
          if (!(error instanceof ProviderError) || error.code === "RATE_LIMITED") throw error;
          results.push({ repository, read: false, errorCode: error.toSafeMessage() });
        }
      }

      return {
        supported: true,
        repositories: results,
        fetchedAt: new Date(),
        repositoriesScanned: results.filter((result) => result.read).length,
        repositoriesSkipped: skipped,
        repositoriesFailed: results.filter((result) => !result.read).length,
      };
    },

    // GitLab compute usage arrives with M14-05.
    async listCiBilling(): Promise<CiBillingOutcome> {
      return { supported: false, billing: null, usage: [], fetchedAt: new Date() };
    },

    async listCiQuota(request: IssueSyncRequest): Promise<CiQuotaOutcome> {
      const now = new Date();
      const period = currentMonthPeriod(now);
      const empty = {
        periodStart: period.start,
        periodEnd: period.end,
        minutesUsed: null,
        purchasedMinutes: null,
        currency: "USD",
      };

      if (!request.owner) {
        return { supported: true, quota: { ...empty, state: "NOT_AUTHORISED" }, fetchedAt: now };
      }

      const base = resolveInstanceBase(request.instanceUrl);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "PRIVATE-TOKEN": request.token,
      };

      try {
        const { data } = await requestJson<unknown>({
          url: `${base}/api/v4/namespaces/${encodeURIComponent(request.owner)}/usage_quota`,
          headers,
          fetchImpl: request.fetchImpl ?? fetch,
          signal: request.signal,
          classifyError: classifyGitLabError,
        });
        const body = object(data, "usage quota");
        return {
          supported: true,
          quota: {
            ...empty,
            state: "OK",
            minutesUsed: optionalNumber(body.minutes_used ?? body.total_minutes_used),
            purchasedMinutes: optionalNumber(body.purchased_minutes ?? body.total_minutes),
          },
          fetchedAt: now,
        };
      } catch (error) {
        if (error instanceof ProviderError && error.code === "RATE_LIMITED") throw error;
        const state =
          error instanceof ProviderError &&
          (error.code === "UNAUTHORIZED" || error.code === "NOT_FOUND")
            ? "NOT_AUTHORISED"
            : "ERROR";
        return { supported: true, quota: { ...empty, state }, fetchedAt: now };
      }
    },

    listDelivery: (request: IssueSyncRequest) => listGitLabDelivery(request),
  };
}

/** GitLab delivery history (M14-03); exported so tests can pin `now`. */
export async function listGitLabDelivery(
  request: IssueSyncRequest,
  now: Date = new Date(),
): Promise<DeliverySyncOutcome> {
  const fetchImpl = request.fetchImpl ?? fetch;
  const pageSize = request.pageSize ?? DEFAULT_DELIVERY_PAGE_SIZE;
  const maxRepositories = request.maxRepositories ?? DEFAULT_MAX_REPOSITORIES;
  const base = resolveInstanceBase(request.instanceUrl);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "PRIVATE-TOKEN": request.token,
  };
  const windowStart = new Date(now.getTime() - DELIVERY_WINDOW_DAYS * DAY_MS);
  const { repositories, skipped } = selectRepositoriesToScan(
    request.projects,
    maxRepositories,
  );

  const results: DeliveryRepositoryResult[] = [];

  for (const repository of repositories) {
    try {
      const projectPath = `/api/v4/projects/${encodeURIComponent(repository)}`;
      const mergeRequestsUrl = `${base}${projectPath}/merge_requests?state=all&scope=all&order_by=updated_at&sort=desc&per_page=${pageSize}&updated_after=${encodeURIComponent(windowStart.toISOString())}`;
      const { data: mergeRequestData, response: mergeRequestResponse } =
        await requestJson<unknown>({
          url: mergeRequestsUrl,
          headers,
          fetchImpl,
          signal: request.signal,
          classifyError: classifyGitLabError,
        });
      if (!Array.isArray(mergeRequestData)) throw invalid("merge requests");

      const readMergeRequests = (mergeRequestData as unknown[]).map((raw) =>
        object(raw, "merge request"),
      );
      const inWindow = readMergeRequests.filter(
        (mergeRequest) => instant(mergeRequest.updated_at, "merge request updated_at") >= windowStart,
      );
      const hasNextPage =
        nextPageNumber(mergeRequestResponse.headers.get("x-next-page")) !== null;

      const deploymentsUrl = `${base}${projectPath}/deployments?per_page=${pageSize}&order_by=created_at&sort=desc`;
      const { data: deploymentData } = await requestJson<unknown>({
        url: deploymentsUrl,
        headers,
        fetchImpl,
        signal: request.signal,
        classifyError: classifyGitLabError,
      });
      if (!Array.isArray(deploymentData)) throw invalid("deployments");

      const pullRequests: ProviderPullRequest[] = [];
      const timeEntries = new Map<string, ProviderTimeEntry>();

      for (const mergeRequest of inWindow) {
        const number = count(mergeRequest.iid, "merge request iid");
        const childBase = `${base}${projectPath}/merge_requests/${number}`;

        const commits = await optionalList(
          `${childBase}/commits?per_page=100`,
          headers,
          fetchImpl,
          request.signal,
        );
        const commitRows = (commits?.items ?? []).map((raw) => {
          const commit = object(raw, "commit");
          return {
            sha: text(commit.id, "commit id"),
            // GitLab exposes a display name and an email, not a login: neither is copied.
            authorLogin: null,
            committedAt: instant(commit.committed_date ?? commit.committed_at, "commit date"),
          };
        });
        const commitsTotal = commits ? headerTotal(commits.response, "x-total") : null;
        const commitsCount = commitsTotal ?? commitRows.length;
        const commitsTruncated =
          commits === null ||
          commitsCount > commitRows.length ||
          nextPageNumber(commits.response.headers.get("x-next-page")) !== null;

        const approvals = await optionalObject(
          `${childBase}/approvals`,
          headers,
          fetchImpl,
          request.signal,
        );
        const reviews = approvals ? approvedReviews(approvals, number) : [];

        const closing = await optionalList(
          `${childBase}/closes_issues?per_page=100`,
          headers,
          fetchImpl,
          request.signal,
        );

        const timelogs = await optionalList(
          `${childBase}/timelogs?per_page=100`,
          headers,
          fetchImpl,
          request.signal,
        );
        const timelogRows = (timelogs?.items ?? []).map((raw) =>
          normaliseGitLabTimeEntry(raw, repository, number),
        );
        for (const entry of timelogRows) timeEntries.set(entry.externalId, entry);
        const timelogsTruncated =
          timelogs === null ||
          nextPageNumber(timelogs.response.headers.get("x-next-page")) !== null;

        pullRequests.push({
          externalId: String(count(mergeRequest.id, "merge request id")),
          repository,
          number,
          title: text(mergeRequest.title, "merge request title"),
          url: text(mergeRequest.web_url, "merge request url"),
          authorLogin: username(mergeRequest.author),
          state: mergeRequestState(mergeRequest.state),
          isDraft: mergeRequest.draft === true || mergeRequest.work_in_progress === true,
          baseBranch: text(mergeRequest.target_branch, "merge request target branch"),
          headBranch: text(mergeRequest.source_branch, "merge request source branch"),
          // Line counts need the diff endpoint, which the authorised scope excludes.
          additions: null,
          deletions: null,
          changedFiles: changesCount(mergeRequest.changes_count),
          commitsCount,
          commentsCount: count(mergeRequest.user_notes_count, "merge request comments"),
          reviewsCount: reviews.length,
          openedAt: instant(mergeRequest.created_at, "merge request created_at"),
          closedAt: optionalInstant(mergeRequest.closed_at),
          mergedAt: optionalInstant(mergeRequest.merged_at),
          updatedAt: instant(mergeRequest.updated_at, "merge request updated_at"),
          childrenTruncated:
            commitsTruncated || approvals === null || closing === null || timelogsTruncated,
          // No file list without the diff endpoint.
          files: [],
          reviews,
          commits: commitRows,
          issueLinks: closing ? closingIssues(closing.items, repository) : [],
        });
      }

      results.push({
        repository,
        read: true,
        pullRequests,
        releases: [],
        deployments: (deploymentData as unknown[]).map((raw) =>
          normaliseGitLabDeployment(raw, repository),
        ),
        timeEntries: [...timeEntries.values()],
        // Every read merge request is still inside the window and more exist.
        windowTruncated: hasNextPage && inWindow.length === readMergeRequests.length,
      });
    } catch (error) {
      if (!(error instanceof ProviderError) || error.code === "RATE_LIMITED") throw error;
      results.push({ repository, read: false, errorCode: error.toSafeMessage() });
    }
  }

  return {
    supported: true,
    repositories: results,
    windowStart,
    fetchedAt: now,
    repositoriesScanned: results.filter((result) => result.read).length,
    repositoriesSkipped: skipped,
    repositoriesFailed: results.filter((result) => !result.read).length,
  };
}
