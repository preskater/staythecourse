import type { SessionUser } from "@/lib/auth/guard";
import { todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { readForecastInputs } from "./forecast.repository";
import {
  calculateForecast,
  CURRENT_FORECAST_RULE_VERSION,
  type ForecastResult,
} from "./forecast";
import { canReadProfitability, ProfitabilityForbiddenError } from "./service";

/**
 * Forecast at completion (M15-02) entry point: read the workspace's inputs, then run
 * the pure calculation. Like profitability (M15-01), it exposes internal costs, so
 * it requires `read-internal-rates` before any read.
 */
export async function getForecastAtCompletion(
  user: Pick<SessionUser, "workspace">,
  options: { asOf?: Date; version?: string } = {},
): Promise<ForecastResult> {
  if (!canReadProfitability(user)) throw new ProfitabilityForbiddenError();

  const asOf = options.asOf ?? todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  return calculateForecast(
    await readForecastInputs(user.workspace.id, asOf),
    asOf,
    options.version ?? CURRENT_FORECAST_RULE_VERSION,
  );
}
