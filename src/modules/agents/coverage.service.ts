import type { SessionUser } from "@/lib/auth/guard";
import { todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { hasModule } from "@/modules/catalog/catalog";
import { hasPermission } from "@/modules/identity/permissions";
import {
  ProfitabilityInputTooLargeError,
  readProfitabilityInputs,
} from "@/modules/profitability/repository";
import {
  calculateAgentCostCoverage,
  type AgentCostCoverageReport,
  type CoverageRevenueInputs,
} from "./coverage";
import { readCoverageRuns } from "./coverage.repository";

/**
 * Agent cost coverage (M15-04) entry point: read the bounded run history, then the
 * project revenue when the `micro-business` module is active, then run the pure
 * calculation. Costs and project revenue are confidential: the section requires
 * `read-internal-rates` before any read.
 */
export type RevenueReadState = "ok" | "module-inactive" | "too-large";

export type AgentCostCoverageResult = {
  report: AgentCostCoverageReport;
  revenueState: RevenueReadState;
};

export function canReadAgentCostCoverage(user: Pick<SessionUser, "workspace">): boolean {
  return hasPermission(user.workspace.role, "read-internal-rates");
}

export async function getAgentCostCoverage(
  user: Pick<SessionUser, "workspace">,
  options: { asOf?: Date } = {},
): Promise<AgentCostCoverageResult | null> {
  if (!canReadAgentCostCoverage(user)) return null;

  const workspace = user.workspace;
  const asOf = options.asOf ?? todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  const includeRevenue = hasModule(workspace, "micro-business");

  const { runs, truncated } = await readCoverageRuns(workspace.id);

  let revenue: CoverageRevenueInputs | null = null;
  let revenueState: RevenueReadState = includeRevenue ? "ok" : "module-inactive";
  if (includeRevenue) {
    try {
      const inputs = await readProfitabilityInputs(workspace.id, { from: null, to: asOf });
      revenue = { projects: inputs.projects, revenueDocuments: inputs.revenueDocuments };
    } catch (error) {
      if (error instanceof ProfitabilityInputTooLargeError) {
        revenueState = "too-large";
      } else {
        throw error;
      }
    }
  }

  return {
    report: calculateAgentCostCoverage({ runs, revenue }, asOf, { truncated }),
    revenueState,
  };
}
