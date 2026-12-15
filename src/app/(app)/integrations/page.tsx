import Link from "next/link";
import {
  Badge,
  Card,
  EmptyState,
  Notice,
  PageHeader,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { requirePermission } from "@/lib/auth/guard";
import { ModuleDisabled } from "@/components/module-disabled";
import { hasModule } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import { formatInstant } from "@/lib/dates";
import { readSearchParam } from "@/lib/search-params";
import { readTableSort } from "@/lib/table-sort";
import {
  describeInstance,
  describeSyncRun,
  formatRunDuration,
  INTEGRATION_PROVIDERS,
  isSyncStale,
  ISSUE_KINDS,
  type IntegrationProvider,
  type SyncRunSummary,
} from "@/modules/integrations/domain";
import {
  collectIssueFilterOptions,
  FILTER_NONE,
  filterIssues,
  ISSUE_FLAGS,
  ISSUE_SORTS,
  type IssueFilters,
} from "@/modules/integrations/issues";
import { buildRepositoryHealth } from "@/modules/integrations/health";
import {
  ACTIVITY_SORT_KEYS,
  buildActivityMetrics,
  DEFAULT_ACTIVITY_SORT,
} from "@/modules/integrations/metrics";
import {
  buildWorkQueue,
  DEFAULT_QUEUE_SORT,
  QUEUE_SORT_KEYS,
} from "@/modules/integrations/work-queue";
import {
  listCiRepositories,
  listConnections,
  listIssues,
  listMilestones,
  listProjects,
  listProviderCache,
  listSyncRuns,
} from "@/modules/integrations/repository";
import { connectProviderAction, syncConnectionAction } from "./actions";
import { ActivityMetricsCard } from "./activity-metrics-card";
import { CiStatusCard } from "./ci-status-card";
import { IssueExplorer } from "./issue-explorer";
import { IssuesCard } from "./issues-card";
import { MilestonesCard } from "./milestones-card";
import { ProviderCacheCard } from "./provider-cache-card";
import { RepositoryHealthCard } from "./repository-health-card";
import { WorkQueueCard } from "./work-queue-card";

export const dynamic = "force-dynamic";

const STATUS_MESSAGES: Record<string, { tone: "info" | "warning" | "error"; text: string }> = {
  connected: {
    tone: "info",
    text: "Connexion enregistrée. Lancez une synchronisation pour récupérer les projets autorisés.",
  },
  invalid: {
    tone: "error",
    text: "Connexion refusée : vérifiez le fournisseur, l'URL d'instance et le jeton.",
  },
  deleted: {
    tone: "info",
    text: "Connexion supprimée : jeton local détruit, données fournisseur effacées. Pensez à révoquer le jeton chez le fournisseur si ce n'est pas déjà fait.",
  },
  not_found: {
    tone: "warning",
    text: "Connexion introuvable dans cet espace.",
  },
};

/** Read-only scopes, displayed so the requested permissions stay explicit. */
const SCOPES: Record<IntegrationProvider, string> = {
  GITHUB: "repo:read, public_repo:read, actions:read",
  GITLAB: "read_api",
};

/** Providers whose open issues are fetched. See the GitLab adapter for the reasons. */
const ISSUE_TRACKING_PROVIDERS: readonly IntegrationProvider[] = ["GITHUB"];

export default async function IntegrationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePermission("read-developer");
  // A direct link explains the state instead of a 404, and reads nothing of the module.
  if (!hasModule(user.workspace, "development")) {
    return <ModuleDisabled moduleKey="development" workspace={user.workspace} />;
  }
  const params = await searchParams;
  const canManageCredentials = hasPermission(user.workspace, "manage-credentials");
  const [connections, issues, milestones, runs, projects, cacheEntries, ciRepositories] =
    await Promise.all([
      listConnections(user.workspace.id),
      listIssues(user.workspace.id),
      listMilestones(user.workspace.id),
      listSyncRuns(user.workspace.id),
      listProjects(user.workspace.id),
      listProviderCache(user.workspace.id),
      listCiRepositories(user.workspace.id),
    ]);

  // One clock for the whole page: a connection stale at render is stale everywhere.
  const now = new Date();
  const isStaleAt = (date: Date) => isSyncStale(date, now);

  // The newest run per connection is what "the last synchronisation" means; the
  // full list below it is the history.
  const latestRuns = new Map<string, SyncRunSummary>();
  for (const run of runs) {
    if (!latestRuns.has(run.connectionId)) {
      latestRuns.set(run.connectionId, run);
    }
  }

  const issueConnections = connections.filter((connection) =>
    ISSUE_TRACKING_PROVIDERS.includes(connection.provider),
  );
  const lastIssueSync = issueConnections.reduce<Date | null>((latest, connection) => {
    if (!connection.lastSyncedAt) {
      return latest;
    }

    return !latest || connection.lastSyncedAt > latest ? connection.lastSyncedAt : latest;
  }, null);

  const status = typeof params.status === "string" ? params.status : undefined;
  const sync = typeof params.sync === "string" ? params.sync : undefined;
  const reason = typeof params.reason === "string" ? params.reason : undefined;
  const code = typeof params.code === "string" ? params.code : undefined;
  // Repository focused in the issues card (`?repo=owner/name`). An unknown value
  // simply shows every repository: no need to fail on a stale bookmark.
  const selectedRepository = readSearchParam(params, "repo");

  // Explorer filters. Every value is validated against what actually exists in the data
  // before it is applied. A stale bookmark naming a deleted repository would otherwise
  // filter everything out while its select shows "Tous" — a screen that lies, which is
  // worse than a filter that is simply ignored.
  const filterOptions = collectIssueFilterOptions(issues);
  const requestedAssignee = readSearchParam(params, "assignee");
  const requestedMilestone = readSearchParam(params, "milestone");
  const requestedLabel = readSearchParam(params, "label");

  const filters: IssueFilters = {
    repository: filterOptions.repositories.includes(selectedRepository ?? "")
      ? selectedRepository
      : undefined,
    kind: ISSUE_KINDS.find((kind) => kind === readSearchParam(params, "kind")),
    assignee:
      requestedAssignee === FILTER_NONE
        ? filterOptions.hasUnassigned
          ? FILTER_NONE
          : undefined
        : filterOptions.assignees.includes(requestedAssignee ?? "")
          ? requestedAssignee
          : undefined,
    label: filterOptions.labels.includes(requestedLabel ?? "") ? requestedLabel : undefined,
    milestone:
      requestedMilestone === FILTER_NONE
        ? filterOptions.hasWithoutMilestone
          ? FILTER_NONE
          : undefined
        : filterOptions.milestones.includes(requestedMilestone ?? "")
          ? requestedMilestone
          : undefined,
    flags: ISSUE_FLAGS.filter((flag) => flag === readSearchParam(params, "flag")),
    query: readSearchParam(params, "q"),
    sort: ISSUE_SORTS.find((sort) => sort === readSearchParam(params, "sort")),
  };

  const filteredIssues = filterIssues(issues, filters);

  // The queue reads the same filtered set as the explorer, so a filter can never make
  // the two views disagree about what is being looked at.
  // Column sorts live in the URL too, so a sorted view survives a reload.
  const queueSort = readTableSort(params, "queueSort", QUEUE_SORT_KEYS, DEFAULT_QUEUE_SORT);
  const activitySort = readTableSort(
    params,
    "activitySort",
    ACTIVITY_SORT_KEYS,
    DEFAULT_ACTIVITY_SORT,
  );
  const workQueue = buildWorkQueue(filteredIssues, milestones, { now, sort: queueSort });

  // Activity metrics describe everything stored, not the explorer's selection: a
  // median over "unanswered issues only" would be a different, undocumented metric.
  const activityMetrics = buildActivityMetrics(issues, milestones, projects, {
    now,
    issueTracking: issueConnections.length > 0,
  });
  const lastSync = connections.reduce<Date | null>(
    (latest, connection) =>
      connection.lastSyncedAt && (!latest || connection.lastSyncedAt > latest)
        ? connection.lastSyncedAt
        : latest,
    null,
  );

  return (
    <>
      <PageHeader
        title="Intégrations"
        description="GitHub et GitLab, en lecture seule. Les jetons restent côté serveur, chiffrés au repos."
      />

      {status && STATUS_MESSAGES[status] ? (
        <Notice tone={STATUS_MESSAGES[status].tone}>{STATUS_MESSAGES[status].text}</Notice>
      ) : null}

      {sync === "ok" ? (
        <Notice tone="info">
          Synchronisation terminée. Le détail de ce passage est conservé dans
          l&apos;historique ci-dessous, y compris après un rafraîchissement.
        </Notice>
      ) : null}

      {sync === "error" ? (
        <Notice tone="error">
          Synchronisation en échec ({code ?? "erreur inconnue"}). La dernière synchronisation
          réussie reste affichée : elle n&apos;est pas remplacée par un zéro.
        </Notice>
      ) : null}

      {sync === "skipped" ? (
        <Notice tone="warning">
          Synchronisation ignorée ({reason ?? "raison inconnue"}). Un jeton absent ou
          illisible doit être remplacé avant de réessayer.
        </Notice>
      ) : null}

      {issueConnections.length > 0 ? (
        <WorkQueueCard
          queue={workQueue}
          issueTrackingConnected
          lastSyncedAt={lastIssueSync}
          sort={queueSort}
          params={params}
        />
      ) : null}

      {lastSync ? (
        <ActivityMetricsCard
          metrics={activityMetrics}
          lastSyncedAt={lastSync}
          sort={activitySort}
          params={params}
        />
      ) : null}

      {lastSync ? (
        <RepositoryHealthCard
          reports={buildRepositoryHealth(projects, milestones, { now })}
          lastSyncedAt={lastSync}
        />
      ) : null}

      {/* CI is read on the same GitHub connections as issues (GitLab pipelines: not yet). */}
      {issueConnections.length > 0 ? (
        <CiStatusCard repositories={ciRepositories} lastSyncedAt={lastIssueSync} />
      ) : null}

      <Card
        title="Connexions"
        collapsible
        description="Un jeton n'est jamais renvoyé au navigateur : seul son état est affiché."
      >
        {connections.length === 0 ? (
          <EmptyState
            title="Non connecté"
            description="Aucun fournisseur n'est configuré. Un état vide ne signifie pas « aucun projet » : rien n'a encore été interrogé."
          />
        ) : (
          <TableShell caption="Connexions aux fournisseurs">
            <thead>
              <tr>
                <th scope="col" className={thClass}>
                  Fournisseur
                </th>
                <th scope="col" className={thClass}>
                  Instance / périmètre
                </th>
                <th scope="col" className={thClass}>
                  État
                </th>
                <th scope="col" className={thClass}>
                  Dernière synchronisation
                </th>
                <th scope="col" className={thClass}>
                  Action
                </th>
              </tr>
            </thead>
            <tbody>
              {connections.map((connection) => (
                <tr key={connection.id}>
                  <td className={tdClass}>
                    <span className="font-medium">{connection.provider}</span>
                    <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                      scopes : {SCOPES[connection.provider]}
                    </span>
                  </td>
                  <td className={tdClass}>
                    {describeInstance(connection.provider, connection.instanceUrl)}
                    <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                      {connection.externalOwner ?? "tous les accès du jeton"}
                    </span>
                  </td>
                  <td className={tdClass}>
                    {connection.status === "CONNECTED" && connection.lastSyncedAt ? (
                      <>
                        <Badge tone={isStaleAt(connection.lastSyncedAt) ? "warning" : "positive"}>
                          {connection.projectCount} projet(s)
                          {isStaleAt(connection.lastSyncedAt) ? " — données anciennes" : ""}
                        </Badge>
                        {ISSUE_TRACKING_PROVIDERS.includes(connection.provider) ? (
                          <span className="mt-1 block">
                            <Badge tone={connection.issueCount > 0 ? "warning" : "neutral"}>
                              {connection.issueCount} issue(s) ouverte(s)
                            </Badge>
                          </span>
                        ) : null}
                      </>
                    ) : connection.status === "ERROR" ? (
                      <Badge tone="negative">
                        Erreur{connection.lastSyncError ? ` — ${connection.lastSyncError}` : ""}
                      </Badge>
                    ) : (
                      <Badge tone="warning">Jamais synchronisé</Badge>
                    )}
                  </td>
                  <td className={tdClass}>
                    {connection.lastSyncedAt ? (
                      formatInstant(connection.lastSyncedAt)
                    ) : (
                      <span className="text-zinc-500 dark:text-zinc-400">Aucune</span>
                    )}
                  </td>
                  <td className={tdClass}>
                    <div className="flex flex-wrap items-center gap-2">
                      <form action={syncConnectionAction}>
                        <input type="hidden" name="connectionId" value={connection.id} />
                        {/* A synchronisation must not lose the repository being read. */}
                        <input
                          type="hidden"
                          name="repository"
                          value={selectedRepository ?? ""}
                        />
                        <button
                          type="submit"
                          className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                        >
                          Synchroniser
                        </button>
                      </form>
                      {canManageCredentials ? (
                        <Link
                          href={`/integrations/${connection.id}/delete`}
                          className="rounded-md border border-rose-300 px-3 py-1.5 text-sm text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950"
                        >
                          Supprimer
                        </Link>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableShell>
        )}
      </Card>

      <Card
        title="Synchronisations"
        collapsible
        description="Chaque passage est conservé : état, volumes et durée. Un dépôt non lu garde ses données inconnues — jamais comptées comme vides."
      >
        {runs.length === 0 ? (
          <EmptyState
            title="Aucune synchronisation"
            description="Aucun passage n'a encore été enregistré. Lancez une synchronisation depuis la table ci-dessus : son détail apparaîtra ici, même après un rafraîchissement."
          />
        ) : (
          <TableShell caption="Dernière synchronisation par connexion">
            <thead>
              <tr>
                <th scope="col" className={thClass}>Connexion</th>
                <th scope="col" className={thClass}>Résultat</th>
                <th scope="col" className={thClass}>Terminé</th>
                <th scope="col" className={thClass}>Durée</th>
                <th scope="col" className={thClass}>Lus</th>
                <th scope="col" className={thClass}>Créés</th>
                <th scope="col" className={thClass}>Mis à jour</th>
                <th scope="col" className={thClass}>Ignorés</th>
                <th scope="col" className={thClass}>Échecs</th>
                <th scope="col" className={thClass}>Relances</th>
                <th scope="col" className={thClass}>Historique</th>
              </tr>
            </thead>
            <tbody>
              {connections
                .filter((connection) => latestRuns.has(connection.id))
                .map((connection) => {
                  const run = latestRuns.get(connection.id)!;
                  const outcome = describeSyncRun(run, { now });

                  return (
                    <tr key={run.id}>
                      <td className={tdClass}>
                        {connection.provider}
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          {describeInstance(connection.provider, connection.instanceUrl)}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <Badge tone={outcome.tone}>{outcome.label}</Badge>
                        {outcome.note ? (
                          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                            {outcome.note}
                          </span>
                        ) : null}
                      </td>
                      <td className={tdClass}>
                        {run.finishedAt ? formatInstant(run.finishedAt) : "—"}
                      </td>
                      <td className={tdClass}>
                        {formatRunDuration(run.startedAt, run.finishedAt)}
                      </td>
                      <td className={tdClass}>{run.fetched}</td>
                      <td className={tdClass}>{run.created}</td>
                      <td className={tdClass}>{run.updated}</td>
                      <td className={tdClass}>{run.skipped}</td>
                      <td className={tdClass}>{run.failed}</td>
                      <td className={tdClass}>{run.retries}</td>
                      <td className={tdClass}>
                        <a href="#historique-synchronisations" className="underline">
                          Voir
                        </a>
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </TableShell>
        )}
      </Card>

      {runs.length > 0 ? (
        <div id="historique-synchronisations">
          <Card
            title="Historique des synchronisations"
            collapsible
            defaultOpen={false}
            description="Les 50 derniers passages, du plus récent au plus ancien. La politique de conservation est documentée dans docs/architecture/overview.md."
          >
            <TableShell caption="Historique des synchronisations">
              <thead>
                <tr>
                  <th scope="col" className={thClass}>Terminé</th>
                  <th scope="col" className={thClass}>Connexion</th>
                  <th scope="col" className={thClass}>Résultat</th>
                  <th scope="col" className={thClass}>Durée</th>
                  <th scope="col" className={thClass}>Lus</th>
                  <th scope="col" className={thClass}>Créés</th>
                  <th scope="col" className={thClass}>Mis à jour</th>
                  <th scope="col" className={thClass}>Ignorés</th>
                  <th scope="col" className={thClass}>Échecs</th>
                  <th scope="col" className={thClass}>Relances</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const outcome = describeSyncRun(run, { now });

                  return (
                    <tr key={run.id}>
                      <td className={tdClass}>
                        {run.finishedAt ? formatInstant(run.finishedAt) : "—"}
                      </td>
                      <td className={tdClass}>
                        {run.provider}
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          {run.connectionLabel}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <Badge tone={outcome.tone}>{outcome.label}</Badge>
                        {outcome.note ? (
                          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                            {outcome.note}
                          </span>
                        ) : null}
                      </td>
                      <td className={tdClass}>
                        {formatRunDuration(run.startedAt, run.finishedAt)}
                      </td>
                      <td className={tdClass}>{run.fetched}</td>
                      <td className={tdClass}>{run.created}</td>
                      <td className={tdClass}>{run.updated}</td>
                      <td className={tdClass}>{run.skipped}</td>
                      <td className={tdClass}>{run.failed}</td>
                      <td className={tdClass}>{run.retries}</td>
                    </tr>
                  );
                })}
              </tbody>
            </TableShell>
          </Card>
        </div>
      ) : null}

      {runs.length > 0 ? <ProviderCacheCard entries={cacheEntries} now={now} /> : null}

      <IssuesCard
        issues={issues}
        issueTrackingConnected={issueConnections.length > 0}
        lastSyncedAt={lastIssueSync}
        selectedRepository={selectedRepository}
      />

      {issueConnections.length > 0 ? (
        <>
          <IssueExplorer
            issues={filteredIssues}
            totalCount={issues.length}
            filters={filters}
            options={filterOptions}
          />

          <MilestonesCard milestones={milestones} lastSyncedAt={lastIssueSync} />
        </>
      ) : null}

      <Card
        title="Ajouter ou remplacer une connexion"
        collapsible
        defaultOpen={false}
        description="Créez un jeton dédié en lecture seule. Le jeton est chiffré avant d'être enregistré (AES-256-GCM)."
      >
        <form action={connectProviderAction} className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Fournisseur</span>
            <select
              name="provider"
              required
              className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
            >
              {INTEGRATION_PROVIDERS.map((provider) => (
                <option key={provider} value={provider}>
                  {provider}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">URL d&apos;instance</span>
            <input
              name="instanceUrl"
              placeholder="https://gitlab.example.com (vide = instance publique)"
              className="w-72 rounded-md border border-zinc-300 bg-white px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
            />
          </label>

          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Organisation ou groupe</span>
            <input
              name="externalOwner"
              placeholder="Optionnel"
              className="w-56 rounded-md border border-zinc-300 bg-white px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
            />
          </label>

          <label className="flex flex-1 flex-col gap-1 text-sm">
            <span className="font-medium">Jeton (lecture seule)</span>
            <input
              name="token"
              type="password"
              required
              autoComplete="off"
              className="w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
            />
          </label>

          <button
            type="submit"
            className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
          >
            Enregistrer
          </button>
        </form>
      </Card>

      <Notice tone="warning">
        Avant de connecter un GitLab d&apos;entreprise, vérifiez la politique interne :
        seuls les projets explicitement autorisés doivent être suivis. Le dashboard ne
        copie aucun contenu de code source.
      </Notice>
    </>
  );
}
