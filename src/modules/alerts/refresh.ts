import Decimal from "decimal.js";
import { currentMonthKey, monthRange, parseMonthKey, todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import {
  evaluateBudgetOverrun,
  evaluateBudgetThreshold,
  evaluateLowBalance,
  evaluateUnusualExpense,
} from "@/modules/budget/alerts";
import { buildBudgetReport } from "@/modules/budget/report";
import {
  listAccountBalanceTotals,
  listAccountsForManagement,
  listBudgets,
  listTransactionsForSeries,
} from "@/modules/budget/repository";
import {
  evaluateAiBudgetOverrun,
  evaluateAiBudgetThreshold,
  type AiBudget,
} from "@/modules/ai-costs/budgets";
import { listAiBudgets, readAiBudgetSpend } from "@/modules/ai-costs/repository";
import {
  listAgentBudgetThresholds,
  type AgentBudgetThresholds,
} from "@/modules/agents/policy.repository";
import { evaluateStaleIntegration } from "@/modules/integrations/alerts";
import { listConnections } from "@/modules/integrations/repository";
import {
  evaluateClientConcentration,
  evaluateOverdueInvoice,
  evaluatePaymentDelayPattern,
  evaluateRunwayDeterioration,
  evaluateUpcomingObligation,
} from "@/modules/micro-business/alerts";
import { computeCashForecast } from "@/modules/micro-business/cash-forecast";
import { loadCashForecastData } from "@/modules/micro-business/cash-forecast.repository";
import { evaluateOverdueEvent } from "@/modules/real-estate/alerts";
import { listDueCashflows } from "@/modules/real-estate/repository";
import type { Viewer } from "@/modules/identity/scope";
import { excludeUnavailableResolves, planAlertChanges } from "./lifecycle";
import { evaluateMarginRiskCandidates } from "./margin-risk";
import { applyAlertPlan, listAlerts, listAlertRules } from "./repository";
import { resolveAlertRules, type AlertKind } from "./domain";

/**
 * One evaluation pass of the alert engine (BP-05), run server-side on demand.
 *
 * Pages that warn the owner call this while rendering (the same on-demand pattern the
 * Prévisions tab uses to materialise a month): the conditions are read now, compared to
 * the stored episodes, and the differences are written — never the other way around.
 * No rule touches the ledger: an alert is an observation, and dismissing one only
 * silences the warning.
 *
 * The pass is bounded: accounts with their grouped balances, the month's budgets and
 * transactions, the connections, the due cashflows, the stored episodes. A read that
 * could be partial (the month series hitting its row bound) makes the depending rules
 * stay quiet rather than accuse on half-read data.
 */

export type AlertRefreshSummary = {
  created: number;
  refreshed: number;
  reopened: number;
  resolved: number;
  /** Episodes open after the pass. */
  active: number;
};

export async function refreshAlerts(
  viewer: Viewer,
  options: { now?: Date } = {},
): Promise<AlertRefreshSummary> {
  const now = options.now ?? new Date();
  const monthKey = currentMonthKey(now);
  const { year, month } = parseMonthKey(monthKey);
  const range = monthRange(year, month);
  const timeZone = publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE;
  const asOf = todayDateOnly(timeZone, now);

  const [ruleRows, accounts, balanceTotals, budgets, monthSeries, connections, dueCashflows, existing, aiBudgets, cashData] =
    await Promise.all([
      listAlertRules(viewer.workspaceId),
      listAccountsForManagement(viewer),
      listAccountBalanceTotals(viewer),
      listBudgets(viewer, { year, month }),
      listTransactionsForSeries(viewer, { from: range.start, to: range.end }),
      listConnections(viewer.workspaceId),
      listDueCashflows(viewer, { until: now }),
      listAlerts(viewer),
      listAiBudgets(viewer.workspaceId),
      loadCashForecastData(viewer.workspaceId, { asOf, timeZone }),
    ]);
  // The month the budget rules above use (UTC key); spend follows the overview rule.
  const aiSpends =
    aiBudgets.length > 0 ? await readAiBudgetSpend(viewer.workspaceId, aiBudgets, range.start, range.end) : [];

  // Per-agent thresholds (M13-06) only matter for agent-dimension budgets; without
  // one, no policy query is made and the workspace rules apply everywhere.
  const agentThresholds: Map<string, AgentBudgetThresholds> = aiBudgets.some(
    (budget) => budget.dimension === "agent",
  )
    ? await listAgentBudgetThresholds(viewer.workspaceId)
    : new Map();
  const percentFor =
    (field: keyof AgentBudgetThresholds) =>
    (budget: AiBudget): Decimal | null =>
      budget.dimension === "agent" ? agentThresholds.get(budget.dimensionValue)?.[field] ?? null : null;

  const rules = resolveAlertRules(ruleRows);
  const ruleFor = (kind: AlertKind) => rules.find((rule) => rule.kind === kind)!;

  // An account absent from the grouped read has nothing recorded: its balance stays
  // unknown (count 0) and the low-balance rule leaves it alone.
  const byAccount = new Map(balanceTotals.map((total) => [total.accountId, total]));
  const accountBalances = accounts
    .filter((account) => account.archivedAt === null)
    .map((account) => ({
      accountId: account.id,
      accountName: account.name,
      currency: account.currency,
      transactionCount: byAccount.get(account.id)?.transactionCount ?? 0,
      balance: byAccount.get(account.id)?.balance ?? new Decimal(0),
      lowBalanceThreshold: account.lowBalanceThreshold,
    }));

  // One report for both budget rules, so overrun and threshold can never disagree.
  const reportRows = buildBudgetReport(budgets, monthSeries.transactions);
  const budgetRuleOptions = { monthKey, truncated: monthSeries.truncated };

  const cashForecast = computeCashForecast(cashData);

  const marginRisk = await evaluateMarginRiskCandidates(viewer.workspaceId, {
    asOf,
    timeZone,
    ruleFor,
  });

  const candidates = [
    ...evaluateLowBalance(accountBalances, ruleFor("LOW_BALANCE")),
    ...evaluateBudgetOverrun(reportRows, ruleFor("BUDGET_OVERRUN"), budgetRuleOptions),
    ...evaluateBudgetThreshold(reportRows, ruleFor("BUDGET_THRESHOLD"), budgetRuleOptions),
    ...evaluateUnusualExpense(monthSeries.transactions, ruleFor("UNUSUAL_EXPENSE"), {
      truncated: monthSeries.truncated,
    }),
    ...evaluateStaleIntegration(connections, ruleFor("STALE_INTEGRATION"), { now }),
    ...evaluateOverdueEvent(dueCashflows, ruleFor("OVERDUE_EVENT"), { now }),
    ...evaluateAiBudgetOverrun(aiBudgets, aiSpends, ruleFor("AI_BUDGET_OVERRUN"), {
      monthKey,
      percentFor: percentFor("overrunMarginPercent"),
    }),
    ...evaluateAiBudgetThreshold(aiBudgets, aiSpends, ruleFor("AI_BUDGET_THRESHOLD"), {
      monthKey,
      percentFor: percentFor("thresholdPercent"),
    }),
    ...evaluateOverdueInvoice(cashData.receivables, ruleFor("OVERDUE_INVOICE"), { asOf }),
    ...evaluatePaymentDelayPattern(cashData.historyDelays, ruleFor("PAYMENT_DELAY_PATTERN")),
    ...evaluateClientConcentration(cashData.receivables, ruleFor("CLIENT_CONCENTRATION")),
    ...evaluateRunwayDeterioration(cashForecast, ruleFor("RUNWAY_DETERIORATION")),
    ...evaluateUpcomingObligation(cashData.businessExpenses, ruleFor("UPCOMING_OBLIGATION"), {
      asOf,
    }),
    ...marginRisk.candidates,
  ];

  const plan = excludeUnavailableResolves(
    planAlertChanges(
      existing.map((alert) => ({
        id: alert.id,
        fingerprint: alert.fingerprint,
        status: alert.status,
      })),
      candidates,
    ),
    existing,
    marginRisk.unavailable,
  );

  await applyAlertPlan(viewer, plan, now);

  const statusById = new Map(existing.map((alert) => [alert.id, alert.status]));
  const resolvedActive = plan.resolves.filter((id) => statusById.get(id) === "ACTIVE").length;
  const activeBefore = existing.filter((alert) => alert.status === "ACTIVE").length;

  return {
    created: plan.creates.length,
    refreshed: plan.refreshes.length,
    reopened: plan.reopens.length,
    resolved: plan.resolves.length,
    active: activeBefore - resolvedActive + plan.creates.length + plan.reopens.length,
  };
}
