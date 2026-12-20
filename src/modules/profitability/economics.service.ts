import type { SessionUser } from "@/lib/auth/guard";
import { todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { listExplorerOptions } from "@/modules/ai-costs/repository";
import { hasModule } from "@/modules/catalog/catalog";
import type { MappingSelector } from "@/modules/micro-business/mapping";
import { listProjectMappings } from "@/modules/micro-business/mapping.repository";
import type { ProjectSummary } from "@/modules/micro-business/domain";
import { findProject, ProjectRevenueTooLargeError } from "@/modules/micro-business/repository";
import {
  calculateEstimateVariance,
  calculateProjectCosts,
  calculateProjectRevenue,
  type EstimateVariance,
  type ProjectCostSummary,
  type RevenueDocumentDrillRow,
  type RevenueSummary,
} from "./economics";
import {
  EconomicsInputTooLargeError,
  listProjectRevenueDocuments,
  readProjectEstimates,
  readProjectImportedInvoices,
  readProjectTimeEntries,
  readRepositoryNames,
  type ImportedInvoiceRow,
  type TimeEntryRow,
} from "./economics.repository";
import type { ProjectForecast } from "./forecast";
import { ForecastInputTooLargeError } from "./forecast.repository";
import { getForecastAtCompletion } from "./forecast.service";
import { ProfitabilityInputTooLargeError, readProfitabilityInputs } from "./repository";
import type { ProfitabilityRuleVersion } from "./rules";
import { canReadProfitability } from "./service";

export type ProjectEconomicsConfidential = {
  ruleVersion: ProfitabilityRuleVersion;
  costs: ProjectCostSummary[];
  forecast: ProjectForecast[];
  estimateVariance: EstimateVariance[];
  /** The cost explorer only knows projects present in the ledger; link only then. */
  explorerAvailable: boolean;
  explorerFrom: Date | null;
};

export type ProjectDeliveryView = {
  developmentEnabled: boolean;
  mappings: { repository: string; selector: MappingSelector; value: string }[];
  /** Normalised mapping name plus the provider-cased name when a snapshot knows it. */
  repositories: { repository: string; displayName: string | null }[];
  time: {
    totalMinutes: number;
    count: number;
    rows: TimeEntryRow[];
    truncated: boolean;
  } | null;
};

export type ProjectEconomicsView = {
  project: ProjectSummary;
  asOf: Date;
  currencies: string[];
  revenue: RevenueSummary[];
  documents: RevenueDocumentDrillRow[];
  /** Set when the project's revenue documents exceed their bound: hidden, never partial. */
  revenueError: "too-large" | null;
  importedInvoices: { rows: ImportedInvoiceRow[]; truncated: boolean };
  /** `null` when the role may not read internal costs: nothing confidential was read. */
  confidential: ProjectEconomicsConfidential | null;
  /** Set when the confidential reads exceeded their bounds: hidden rather than partial. */
  confidentialError: "too-large" | null;
  delivery: ProjectDeliveryView;
};

/**
 * Project economics page (M15-03) entry point: one project, lifetime up to the as-of
 * day (the workspace's today unless given). Revenue, imported invoices and delivery
 * activity are read for every member; costs, margin, forecast and estimate variance
 * are read and computed only for a role holding `read-internal-rates`.
 */
export async function getProjectEconomics(
  user: Pick<SessionUser, "workspace">,
  projectId: string,
  options: { asOf?: Date; timeZone?: string } = {},
): Promise<ProjectEconomicsView | null> {
  const workspace = user.workspace;
  const asOf = options.asOf ?? todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  const timeZone = options.timeZone ?? publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE;

  const project = await findProject(workspace.id, projectId);
  if (!project) return null;

  const canReadCosts = canReadProfitability(user);
  const developmentEnabled = hasModule(workspace, "development");

  const revenueRead = listProjectRevenueDocuments(workspace.id, projectId)
    .then((documents) => ({ documents, error: null as "too-large" | null }))
    .catch((error: unknown) => {
      if (error instanceof ProjectRevenueTooLargeError) {
        return { documents: [], error: "too-large" as const };
      }
      throw error;
    });

  const [revenueResult, importedInvoices, mappings, time] = await Promise.all([
    revenueRead,
    readProjectImportedInvoices(workspace.id, projectId, timeZone),
    listProjectMappings(workspace.id),
    developmentEnabled
      ? readProjectTimeEntries(workspace.id, projectId, asOf)
      : Promise.resolve(null),
  ]);

  const revenue = calculateProjectRevenue(projectId, revenueResult.documents, asOf);
  const projectMappings = mappings
    .filter((mapping) => mapping.projectId === projectId)
    .map(({ repository, selector, value }) => ({ repository, selector, value }));
  const repositories = [...new Set(projectMappings.map((mapping) => mapping.repository))].sort();
  const repositoryNames = developmentEnabled
    ? await readRepositoryNames(workspace.id, repositories)
    : new Map<string, string>();

  let confidential: ProjectEconomicsConfidential | null = null;
  let confidentialError: "too-large" | null = null;
  if (canReadCosts) {
    try {
      const [forecastResult, inputs, explorerOptions, estimates] = await Promise.all([
        getForecastAtCompletion(user, { asOf }),
        readProfitabilityInputs(workspace.id, { from: null, to: asOf }),
        listExplorerOptions(workspace.id),
        readProjectEstimates(workspace.id, projectId, asOf),
      ]);

      const forecast = forecastResult.projects.filter((row) => row.projectId === projectId);
      const costResult = calculateProjectCosts(
        {
          projectId,
          projects: inputs.projects,
          revenueDocuments: inputs.revenueDocuments,
          costEntries: inputs.costEntries,
        },
        asOf,
      );
      const estimateVariance = calculateEstimateVariance(
        {
          projectId,
          estimates,
          costEntries: inputs.costEntries,
          forecast,
        },
        asOf,
      );

      const entryDays = costResult.costs.flatMap((cost) => [
        ...cost.directEntries.map((entry) => entry.periodStart),
        ...cost.overheadEntries.map((entry) => entry.periodStart),
      ]);
      const explorerFrom =
        entryDays.length > 0
          ? entryDays.reduce((earliest, day) => (day < earliest ? day : earliest))
          : null;

      confidential = {
        ruleVersion: costResult.ruleVersion,
        costs: costResult.costs,
        forecast,
        estimateVariance,
        explorerAvailable: explorerOptions.project.includes(projectId),
        explorerFrom,
      };
    } catch (error) {
      if (
        error instanceof EconomicsInputTooLargeError ||
        error instanceof ProfitabilityInputTooLargeError ||
        error instanceof ForecastInputTooLargeError
      ) {
        confidentialError = "too-large";
      } else {
        throw error;
      }
    }
  }

  const currencies = [
    ...new Set([
      ...revenue.summaries.map((row) => row.currency),
      ...(confidential?.costs.map((row) => row.currency) ?? []),
      ...(confidential?.estimateVariance.map((row) => row.currency) ?? []),
      ...importedInvoices.invoices.map((row) => row.currency),
    ]),
  ].sort();

  return {
    project,
    asOf,
    currencies,
    revenue: revenue.summaries,
    documents: revenue.documents,
    revenueError: revenueResult.error,
    importedInvoices: { rows: importedInvoices.invoices, truncated: importedInvoices.truncated },
    confidential,
    confidentialError,
    delivery: {
      developmentEnabled,
      mappings: projectMappings,
      repositories: repositories.map((repository) => ({
        repository,
        displayName: repositoryNames.get(repository) ?? null,
      })),
      time,
    },
  };
}
