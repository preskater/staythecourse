import { monthKeysFrom, monthRange, parseMonthKey, shiftMonthKey } from "@/lib/dates";
import type { Viewer } from "@/modules/identity/scope";
import {
  buildBudgetRecommendations,
  RECOMMENDATION_FORMULA_VERSION,
  RECOMMENDATION_WINDOW_MONTHS,
  type RecommendationSet,
} from "./recommendations";
import {
  listRecommendationBudgets,
  listRecommendationDecisions,
  listRecommendationHistory,
} from "./repository";

/**
 * Reads and builds the recommendations shown for one target month.
 *
 * The window is the six complete months before the target month; the target month's
 * shared envelopes are what an acceptance could update, and recorded decisions suppress
 * a proposal until the formula version changes. `null` with `truncated` means the
 * history exceeded the read bound: the section says so instead of computing on a
 * partial history.
 */
export async function readBudgetRecommendations(
  viewer: Viewer,
  monthKey: string,
): Promise<{ set: RecommendationSet | null; truncated: boolean }> {
  const target = parseMonthKey(monthKey);
  const windowKeys = monthKeysFrom(
    shiftMonthKey(monthKey, -RECOMMENDATION_WINDOW_MONTHS),
    RECOMMENDATION_WINDOW_MONTHS,
  );
  const first = parseMonthKey(windowKeys[0]);
  const last = parseMonthKey(windowKeys[windowKeys.length - 1]);
  const from = monthRange(first.year, first.month).start;
  const to = monthRange(last.year, last.month).end;

  const [history, budgets, decisions] = await Promise.all([
    listRecommendationHistory(viewer, { from, to }),
    listRecommendationBudgets(viewer, { year: target.year, month: target.month }),
    listRecommendationDecisions(viewer, {
      year: target.year,
      month: target.month,
      formulaVersion: RECOMMENDATION_FORMULA_VERSION,
    }),
  ]);

  if (history.truncated) {
    return { set: null, truncated: true };
  }

  const decidedKeys = new Set(
    decisions.map((decision) => `${decision.categoryId}|${decision.currency}`),
  );

  return {
    set: buildBudgetRecommendations({
      target: { year: target.year, month: target.month },
      transactions: history.rows,
      budgets,
      decidedKeys,
    }),
    truncated: false,
  };
}
