import { EXPORT_ROW_LIMIT, toCsv, type CsvColumn } from "@/lib/csv";
import { getPrisma } from "@/lib/db";
import {
  currentMonthKey,
  isValidMonthKey,
  monthRange,
  parseDateOnly,
  parseMonthKey,
  toDateOnlyString,
  yearRange,
} from "@/lib/dates";
import { ALERT_STATUSES, describeAlert, isAlertVisible } from "@/modules/alerts/domain";
import { listAlerts } from "@/modules/alerts/repository";
import { TRANSACTION_TYPES, type TransactionType } from "@/modules/budget/domain";
import {
  computeGoalProgress,
  GOAL_STATUSES,
  type GoalProgress,
} from "@/modules/budget/goals";
import {
  listBudgets,
  listBudgetsInRange,
  listGoals,
  listTransactions,
  readAccountBalance,
  sumGoalContributions,
} from "@/modules/budget/repository";
import type { SessionUser } from "@/lib/auth/guard";
import type { ModuleKey } from "@/modules/catalog/catalog";
import { readableModules } from "@/modules/identity/permissions";
import { viewerOf } from "@/modules/identity/scope";
import { listProperties } from "@/modules/real-estate/repository";

/**
 * CSV export builders, one per entity.
 *
 * Each entity keeps its own Route Handler (`/api/export/transactions`, ...) and the
 * umbrella `/api/export?entity=...` selects one of them: both paths call the builders
 * below, so the guards, the columns and the row bound cannot drift between the two
 * entry points.
 *
 * The guards themselves are **not** here: `serveCsvExport` in `lib/export-route.ts`
 * checks the session, the module and the audit write before any builder runs. A builder
 * only reads, owner-scoped, and never trusts an identifier from the query string.
 *
 * Memory behaviour: every read asks for `EXPORT_ROW_LIMIT + 1` rows. The extra row is
 * what proves the window was cut — it is never written — so a file is at most
 * `EXPORT_ROW_LIMIT` rows plus its header, built once in memory. That is the documented
 * "bound, don't stream" decision (see `lib/csv.ts` and the architecture notes).
 */

export const EXPORT_ENTITIES = [
  "transactions",
  "properties",
  "budgets",
  "goals",
  "alerts",
  "costs",
  "allocations",
  "projects",
  "revenue",
  "agents",
  "recommendations",
] as const;

export type ExportEntity = (typeof EXPORT_ENTITIES)[number];

/** `?entity=` accepts these exact codes, like every other query filter. */
export function isExportEntity(value: string | null): value is ExportEntity {
  return value !== null && (EXPORT_ENTITIES as readonly string[]).includes(value);
}

/** The module an entity depends on, or `null` for alerts (not a module). */
export const EXPORT_MODULES: Record<ExportEntity, ModuleKey | null> = {
  transactions: "budget",
  properties: "real-estate",
  budgets: "budget",
  goals: "budget",
  alerts: null,
  costs: "ai-costs",
  allocations: "ai-costs",
  projects: "micro-business",
  revenue: "micro-business",
  agents: "agents",
  recommendations: "budget",
};

/** One delivered file, plus the facts the audit entry records. */
export type ExportFile = {
  entity: ExportEntity;
  csv: string;
  fileName: string;
  rowCount: number;
  /** True when the read hit the cap: the file is a prefix, not the whole window. */
  truncated: boolean;
  /** What the filters resolved to, in the words the audit entry uses. */
  scope: "month" | "year" | "all" | "range";
  /** Calendar day or month actually applied, when the scope has bounds. */
  from?: string;
  to?: string;
};

/**
 * A filter the caller can fix (a malformed day, a reversed range).
 *
 * Answered as a 400 rather than a silent fallback: a month link with a typo falls back
 * to the current month, but `from`/`to` name an explicit period, and exporting another
 * period than the requested one would be worse than refusing.
 */
export class ExportFilterError extends Error {
  constructor(
    readonly parameter: "from" | "to",
    readonly code: "invalid_date" | "reversed_range",
  ) {
    super(
      code === "reversed_range"
        ? "`from` must not be later than `to`."
        : `Invalid ${parameter}: expected the YYYY-MM-DD format.`,
    );
    this.name = "ExportFilterError";
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** One row more than the cap, so a cut is provable rather than silent. */
const READ_LIMIT = EXPORT_ROW_LIMIT + 1;

/** Splits the rows at the cap and reports whether anything was left out. */
function boundRows<Row>(rows: readonly Row[]): { rows: Row[]; truncated: boolean } {
  return rows.length > EXPORT_ROW_LIMIT
    ? { rows: rows.slice(0, EXPORT_ROW_LIMIT), truncated: true }
    : { rows: [...rows], truncated: false };
}

function parseBound(raw: string | null, parameter: "from" | "to"): Date | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }

  try {
    return parseDateOnly(raw);
  } catch {
    throw new ExportFilterError(parameter, "invalid_date");
  }
}

/**
 * The `from`/`to` window of a request, both bounds being calendar days.
 *
 * `from` is inclusive and `to` is inclusive as the owner writes it; the returned upper
 * bound is the next day, exclusive, which is the convention every read in the project
 * uses (`monthRange`). Both sides are optional: `?from=2026-01-01` reads everything
 * after that day.
 */
function readWindow(params: URLSearchParams): {
  from?: Date;
  to?: Date;
  fromDay?: string;
  toDay?: string;
} {
  const from = parseBound(params.get("from"), "from");
  const to = parseBound(params.get("to"), "to");

  if (from && to && from.getTime() > to.getTime()) {
    throw new ExportFilterError("from", "reversed_range");
  }

  return {
    from,
    to: to ? new Date(to.getTime() + DAY_MS) : undefined,
    fromDay: from ? toDateOnlyString(from) : undefined,
    toDay: to ? toDateOnlyString(to) : undefined,
  };
}

function rangeFileName(prefix: string, from?: string, to?: string): string {
  if (from && to) {
    return `${prefix}-${from}_${to}.csv`;
  }

  return from ? `${prefix}-depuis-${from}.csv` : `${prefix}-jusqua-${to}.csv`;
}

function scopeOf(window: { from?: Date; to?: Date }, fallback: ExportFile["scope"]) {
  return window.from || window.to ? "range" : fallback;
}

/** `YYYY-MM` of a calendar day, for the budget window and its file name. */
function monthKeyOf(day: Date): string {
  return toDateOnlyString(day).slice(0, 7);
}

/* -------------------------------------------------------------------------- */
/* Transactions                                                               */
/* -------------------------------------------------------------------------- */

type TransactionRow = {
  operationDate: string;
  label: string;
  account: string;
  category: string;
  type: string;
  amount: string;
  currency: string;
  reconciledOn: string;
  notes: string;
  sourceRef: string;
};

const TRANSACTION_COLUMNS: CsvColumn<TransactionRow>[] = [
  { key: "operationDate", header: "date_operation" },
  { key: "label", header: "libelle" },
  { key: "account", header: "compte" },
  { key: "category", header: "categorie" },
  { key: "type", header: "type" },
  { key: "amount", header: "montant" },
  { key: "currency", header: "devise" },
  { key: "reconciledOn", header: "pointe_le" },
  { key: "notes", header: "notes" },
  { key: "sourceRef", header: "reference_source" },
];

/**
 * Transactions, with the filters of the operations tab.
 *
 * Scope, first match winning: an explicit `from`/`to` window, then `?all=1` (every
 * month), then `?year=YYYY`, then `?month=YYYY-MM`, then the current month. The account,
 * category, type, text and reconciliation filters apply in every scope, so the file
 * matches what the screen showed.
 */
export async function exportTransactions(
  user: SessionUser,
  params: URLSearchParams,
): Promise<ExportFile> {
  const window = readWindow(params);

  const monthParam = params.get("month");
  const monthKey = isValidMonthKey(monthParam) ? monthParam : currentMonthKey();
  const { year, month } = parseMonthKey(monthKey);
  const allScope = params.get("all") === "1";
  const yearParam = params.get("year");
  const yearRequested = /^\d{4}$/.test(yearParam ?? "") ? Number(yearParam) : null;

  let bounds: { from?: Date; to?: Date } = {};
  let scope: ExportFile["scope"] = "month";
  let fileName = `transactions-${monthKey}.csv`;
  let fromLabel: string | undefined = monthKey;
  let toLabel: string | undefined;

  if (window.from || window.to) {
    bounds = { from: window.from, to: window.to };
    scope = "range";
    fileName = rangeFileName("transactions", window.fromDay, window.toDay);
    fromLabel = window.fromDay;
    toLabel = window.toDay;
  } else if (allScope) {
    scope = "all";
    fileName = "transactions-complet.csv";
    fromLabel = undefined;
  } else if (yearRequested !== null) {
    const range = yearRange(yearRequested);
    bounds = { from: range.start, to: range.end };
    scope = "year";
    fileName = `transactions-${yearRequested}.csv`;
    fromLabel = `${yearRequested}-01-01`;
    toLabel = `${yearRequested}-12-31`;
  } else {
    const range = monthRange(year, month);
    bounds = { from: range.start, to: range.end };
  }

  const rawType = params.get("type");
  const type = TRANSACTION_TYPES.find((value) => value === rawType) as
    | TransactionType
    | undefined;
  const rawReconciled = params.get("reconciled");

  const { rows: transactions, truncated } = boundRows(
    await listTransactions(viewerOf(user), {
      ...bounds,
      accountId: params.get("account") ?? undefined,
      categoryId: params.get("category") ?? undefined,
      type,
      search: params.get("q") ?? undefined,
      reconciled:
        rawReconciled === "0" ? false : rawReconciled === "1" ? true : undefined,
      take: READ_LIMIT,
    }),
  );

  const rows: TransactionRow[] = transactions.map((transaction) => ({
    operationDate: toDateOnlyString(transaction.operationDate),
    label: transaction.label,
    account: transaction.accountName ?? "",
    category: transaction.categoryName ?? "",
    type: transaction.type,
    // Exact decimal string: no float, no thousands separator, dot as separator.
    amount: transaction.amount.toFixed(2),
    currency: transaction.currency,
    reconciledOn:
      transaction.reconciledAt === null ? "" : toDateOnlyString(transaction.reconciledAt),
    notes: transaction.notes ?? "",
    sourceRef: transaction.externalRef ?? "",
  }));

  return {
    entity: "transactions",
    csv: toCsv(rows, TRANSACTION_COLUMNS),
    fileName,
    rowCount: rows.length,
    truncated,
    scope,
    ...(fromLabel ? { from: fromLabel } : {}),
    ...(toLabel ? { to: toLabel } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Properties                                                                 */
/* -------------------------------------------------------------------------- */

type PropertyRow = {
  name: string;
  address: string;
  occupancy: string;
  purchaseDate: string;
  purchasePrice: string;
  estimatedValue: string;
  estimatedValueAsOf: string;
  targetGainRate: string;
  saleDate: string;
  salePrice: string;
  saleCosts: string;
  currency: string;
  priceCurrency: string;
  income: string;
  expenses: string;
  net: string;
  cashflowCount: string;
  /** Entries in another currency, excluded from the totals above and never converted. */
  foreignCurrencyCashflows: string;
  notes: string;
};

const PROPERTY_COLUMNS: CsvColumn<PropertyRow>[] = [
  { key: "name", header: "nom" },
  { key: "address", header: "adresse" },
  { key: "occupancy", header: "occupation" },
  { key: "purchaseDate", header: "date_acquisition" },
  { key: "purchasePrice", header: "prix_acquisition" },
  { key: "estimatedValue", header: "valeur_estimee" },
  { key: "estimatedValueAsOf", header: "valeur_estimee_au" },
  { key: "targetGainRate", header: "objectif_plus_value_pct" },
  { key: "saleDate", header: "date_cession" },
  { key: "salePrice", header: "prix_cession" },
  { key: "saleCosts", header: "frais_cession" },
  { key: "currency", header: "devise" },
  { key: "priceCurrency", header: "devise_prix" },
  { key: "income", header: "recettes" },
  { key: "expenses", header: "charges" },
  { key: "net", header: "solde" },
  { key: "cashflowCount", header: "nombre_de_flux" },
  { key: "foreignCurrencyCashflows", header: "flux_hors_devise_des_totaux" },
  { key: "notes", header: "notes" },
];

/**
 * Properties with their totals.
 *
 * `from`/`to` select an **acquisition** window: it is the only dated fact every property
 * carries. A property without an acquisition date is therefore absent from a windowed
 * file — it cannot be said to belong to the period. The money columns stay the lifetime
 * totals of each property, window or not.
 */
export async function exportProperties(
  user: SessionUser,
  params: URLSearchParams,
): Promise<ExportFile> {
  const window = readWindow(params);

  const { rows: properties, truncated } = boundRows(
    await listProperties(viewerOf(user), {
      from: window.from,
      to: window.to,
      take: READ_LIMIT,
    }),
  );

  const rows: PropertyRow[] = properties.map((property) => ({
    name: property.name,
    address: property.address ?? "",
    occupancy: property.occupancy,
    purchaseDate: property.purchaseDate ? toDateOnlyString(property.purchaseDate) : "",
    purchasePrice: property.purchasePrice ? property.purchasePrice.toFixed(2) : "",
    estimatedValue: property.estimatedValue ? property.estimatedValue.toFixed(2) : "",
    estimatedValueAsOf: property.estimatedValueAsOf
      ? toDateOnlyString(property.estimatedValueAsOf)
      : "",
    targetGainRate: property.targetGainRate.toFixed(2),
    saleDate: property.saleDate ? toDateOnlyString(property.saleDate) : "",
    salePrice: property.salePrice ? property.salePrice.toFixed(2) : "",
    saleCosts: property.saleCosts ? property.saleCosts.toFixed(2) : "",
    currency: property.currency,
    priceCurrency: property.priceCurrency,
    income: property.income.toFixed(2),
    expenses: property.expenses.toFixed(2),
    net: property.net.toFixed(2),
    cashflowCount: String(property.cashflowCount),
    foreignCurrencyCashflows: String(property.foreignCurrencyCashflows),
    notes: property.notes ?? "",
  }));

  const scope = scopeOf(window, "all");

  return {
    entity: "properties",
    csv: toCsv(rows, PROPERTY_COLUMNS),
    fileName:
      scope === "range"
        ? rangeFileName("immobilier", window.fromDay, window.toDay)
        : "immobilier.csv",
    rowCount: rows.length,
    truncated,
    scope,
    ...(scope === "range" ? { from: window.fromDay, to: window.toDay } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Budgets                                                                    */
/* -------------------------------------------------------------------------- */

type BudgetRow = {
  month: string;
  category: string;
  kind: string;
  currency: string;
  amount: string;
};

const BUDGET_COLUMNS: CsvColumn<BudgetRow>[] = [
  { key: "month", header: "mois" },
  { key: "category", header: "categorie" },
  { key: "kind", header: "nature" },
  { key: "currency", header: "devise" },
  { key: "amount", header: "montant_prevu" },
];

/** The month a budget window ends on, from the exclusive day-after bound. */
function monthOfInclusiveEnd(exclusiveEnd: Date): { year: number; month: number } {
  const lastDay = new Date(exclusiveEnd.getTime() - DAY_MS);
  return { year: lastDay.getUTCFullYear(), month: lastDay.getUTCMonth() + 1 };
}

/**
 * Monthly budgets.
 *
 * One month per file by default (`?month=YYYY-MM`, current month when absent or
 * malformed). A `from`/`to` window selects **whole months**: `from=2026-02-15` starts at
 * February 2026 and `to=2026-04-02` ends at April 2026, because a budget is stored per
 * month, not per day. Only one side is enough; the missing side is unbounded.
 */
export async function exportBudgets(
  user: SessionUser,
  params: URLSearchParams,
): Promise<ExportFile> {
  const window = readWindow(params);

  if (window.from || window.to) {
    const fromMonth = window.from
      ? { year: window.from.getUTCFullYear(), month: window.from.getUTCMonth() + 1 }
      : undefined;
    const toMonth = window.to
      ? // The exclusive end is the day after `to`; when `to` is the last day of its
        // month, that next day would name the following month. Step back one day first.
        monthOfInclusiveEnd(window.to)
      : undefined;

    const { rows: budgets, truncated } = boundRows(
      await listBudgetsInRange(viewerOf(user), {
        from: fromMonth,
        to: toMonth,
        take: READ_LIMIT,
      }),
    );

    const fromKey = window.from ? monthKeyOf(window.from) : undefined;
    const toKey = window.toDay ? window.toDay.slice(0, 7) : undefined;

    const rows: BudgetRow[] = budgets.map((budget) => ({
      month: `${budget.year}-${String(budget.month).padStart(2, "0")}`,
      category: budget.categoryName,
      // Raw kind, like the transactions export keeps the raw type: the file is data.
      kind: budget.categoryKind,
      currency: budget.currency,
      // Exact decimal string: no float, no thousands separator, dot as separator.
      amount: budget.amount.toFixed(2),
    }));

    return {
      entity: "budgets",
      csv: toCsv(rows, BUDGET_COLUMNS),
      fileName: rangeFileName("budgets", fromKey, toKey),
      rowCount: rows.length,
      truncated,
      scope: "range",
      from: fromKey,
      to: toKey,
    };
  }

  const monthParam = params.get("month");
  const monthKey = isValidMonthKey(monthParam) ? monthParam : currentMonthKey();
  const { year, month } = parseMonthKey(monthKey);

  const budgets = await listBudgets(viewerOf(user), { year, month });

  const rows: BudgetRow[] = budgets.map((budget) => ({
    month: monthKey,
    category: budget.categoryName,
    kind: budget.categoryKind,
    currency: budget.currency,
    amount: budget.amount.toFixed(2),
  }));

  return {
    entity: "budgets",
    csv: toCsv(rows, BUDGET_COLUMNS),
    fileName: `budgets-${monthKey}.csv`,
    rowCount: rows.length,
    truncated: false,
    scope: "month",
    from: monthKey,
  };
}

/* -------------------------------------------------------------------------- */
/* Goals                                                                      */
/* -------------------------------------------------------------------------- */

type GoalRow = {
  name: string;
  currency: string;
  targetAmount: string;
  targetDate: string;
  status: string;
  source: string;
  account: string;
  current: string;
  percent: string;
  remaining: string;
  contribution: string;
  note: string;
};

const GOAL_COLUMNS: CsvColumn<GoalRow>[] = [
  { key: "name", header: "nom" },
  { key: "currency", header: "devise" },
  { key: "targetAmount", header: "montant_cible" },
  { key: "targetDate", header: "date_cible" },
  { key: "status", header: "statut" },
  { key: "source", header: "source_montant_actuel" },
  { key: "account", header: "compte" },
  { key: "current", header: "montant_actuel" },
  { key: "percent", header: "progression_pourcent" },
  { key: "remaining", header: "reste" },
  { key: "contribution", header: "contribution_mensuelle" },
  { key: "note", header: "note" },
];

/** How the current amount is sourced, in the same words the screen uses. */
function sourceLabel(goal: { currentAmount: unknown; accountId: string | null }): string {
  if (goal.currentAmount !== null) {
    return "saisi";
  }

  return goal.accountId === null ? "aucune" : "compte";
}

function numericCells(progress: GoalProgress): Pick<
  GoalRow,
  "current" | "percent" | "remaining" | "contribution" | "note"
> {
  if (progress.kind === "UNKNOWN") {
    // Empty cells, and the reason — an unknown value must never read as a zero.
    return { current: "", percent: "", remaining: "", contribution: "", note: progress.reason };
  }

  return {
    current: progress.current.toFixed(2),
    percent: progress.percentage.toFixed(1),
    remaining: progress.remaining.toFixed(2),
    contribution: progress.monthlyContribution?.toFixed(2) ?? "",
    note: progress.contributionNote ?? "",
  };
}

/**
 * Financial goals, with the same progress rules as the screen.
 *
 * `status` filters the file (`ACTIVE`, `ACHIEVED`, `ABANDONED`); an absent or unknown
 * value exports everything. `from`/`to` apply to the **target date**. An unknown current
 * amount is written as an empty cell, never as a zero.
 */
export async function exportGoals(
  user: SessionUser,
  params: URLSearchParams,
): Promise<ExportFile> {
  const window = readWindow(params);
  const rawStatus = params.get("status");
  const status = GOAL_STATUSES.find((value) => value === rawStatus);

  const { rows: goals, truncated } = boundRows(
    await listGoals(viewerOf(user), {
      status,
      from: window.from,
      to: window.to,
      take: READ_LIMIT,
    }),
  );

  // A linked goal reads the recorded balance of its account; an account with nothing
  // recorded yields `null` (unknown), which the progress turns into empty cells. Manual
  // goals read their contribution log, so the file matches the screen exactly.
  //
  // One query per **distinct** account rather than per goal: several goals may watch the
  // same account, and a bounded read must not turn into thousands of round trips.
  const accountIds = [
    ...new Set(
      goals.flatMap((goal) => (goal.accountId === null ? [] : [goal.accountId])),
    ),
  ];

  const [balances, contributionSums] = await Promise.all([
    Promise.all(
      accountIds.map(async (accountId) => {
        const { transactionCount, balance } = await readAccountBalance(
          viewerOf(user),
          accountId,
        );
        return [accountId, transactionCount === 0 ? null : balance] as const;
      }),
    ),
    sumGoalContributions(viewerOf(user)),
  ]);
  const balanceByAccount = new Map(balances);

  const rows: GoalRow[] = goals.map((goal) => {
    const progress = computeGoalProgress(
      goal,
      goal.accountId === null ? null : (balanceByAccount.get(goal.accountId) ?? null),
      { contributionSum: contributionSums.get(goal.id)?.total ?? null },
    );

    return {
      name: goal.name,
      currency: goal.currency,
      targetAmount: goal.targetAmount.toFixed(2),
      targetDate: toDateOnlyString(goal.targetDate),
      status: goal.status,
      source: sourceLabel(goal),
      account: goal.accountName ?? "",
      ...numericCells(progress),
    };
  });

  const scope = scopeOf(window, "all");

  return {
    entity: "goals",
    csv: toCsv(rows, GOAL_COLUMNS),
    fileName:
      scope === "range" ? rangeFileName("objectifs", window.fromDay, window.toDay) : "objectifs.csv",
    rowCount: rows.length,
    truncated,
    scope,
    ...(scope === "range" ? { from: window.fromDay, to: window.toDay } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Alerts                                                                     */
/* -------------------------------------------------------------------------- */

type AlertRow = {
  kind: string;
  status: string;
  triggeredAt: string;
  lastSeenAt: string;
  dismissedAt: string;
  resolvedAt: string;
  reason: string;
};

const ALERT_COLUMNS: CsvColumn<AlertRow>[] = [
  { key: "kind", header: "type" },
  { key: "status", header: "statut" },
  { key: "triggeredAt", header: "declenchee_le" },
  { key: "lastSeenAt", header: "vue_le" },
  { key: "dismissedAt", header: "ecartee_le" },
  { key: "resolvedAt", header: "resolue_le" },
  { key: "reason", header: "raison" },
];

/**
 * Alert episodes, one row each.
 *
 * `status` filters the file; `from`/`to` apply to the **trigger instant**. A URL carries
 * no time zone, so those bounds are UTC calendar days: the file is unambiguous, which
 * matters more than matching the reader's local midnight.
 *
 * Nothing from a module inactive in the workspace is exported, and the reason is
 * recomputed from the stored inputs by the same `describeAlert` the screen uses.
 */
export async function exportAlerts(
  user: SessionUser,
  params: URLSearchParams,
): Promise<ExportFile> {
  const window = readWindow(params);
  const rawStatus = params.get("status");
  const status = ALERT_STATUSES.find((value) => value === rawStatus);

  const alerts = await listAlerts(viewerOf(user), {
    status,
    from: window.from,
    to: window.to,
    take: READ_LIMIT,
  });

  const readable = readableModules(user.workspace, user.workspace.modules);
  const visible = alerts.filter((alert) => isAlertVisible(alert.kind, readable));
  const rows: AlertRow[] = visible.slice(0, EXPORT_ROW_LIMIT).map((alert) => ({
    kind: alert.kind,
    status: alert.status,
    triggeredAt: alert.triggeredAt.toISOString(),
    lastSeenAt: alert.lastSeenAt.toISOString(),
    dismissedAt: alert.dismissedAt?.toISOString() ?? "",
    resolvedAt: alert.resolvedAt?.toISOString() ?? "",
    reason: describeAlert({ kind: alert.kind, inputs: alert.inputs }).reason,
  }));

  const scope = scopeOf(window, "all");

  return {
    entity: "alerts",
    csv: toCsv(rows, ALERT_COLUMNS),
    fileName:
      scope === "range" ? rangeFileName("alertes", window.fromDay, window.toDay) : "alertes.csv",
    rowCount: rows.length,
    // A read that reached the cap may hide visible episodes behind the hidden ones.
    truncated: alerts.length > EXPORT_ROW_LIMIT || visible.length > EXPORT_ROW_LIMIT,
    scope,
    ...(scope === "range" ? { from: window.fromDay, to: window.toDay } : {}),
  };
}


/* -------------------------------------------------------------------------- */
/* Normalized records (M18-05)                                                */
/* -------------------------------------------------------------------------- */

const iso = (value: Date | null | undefined): string => (value ? value.toISOString() : "");
const day = (value: Date | null | undefined): string => (value ? toDateOnlyString(value) : "");
const fixed = (value: { toFixed(digits: number): string } | null | undefined): string =>
  value === null || value === undefined ? "" : value.toFixed(2);
const tagsCell = (tags: readonly string[]): string => tags.join("|");

type CostExportRow = {
  id: string;
  periodStart: string;
  periodEnd: string;
  amount: string;
  currency: string;
  actuality: string;
  status: string;
  sourceKind: string;
  sourceProvider: string;
  sourceExternalId: string;
  sourceImportId: string;
  sourceRowNumber: string;
  sourceEnteredBy: string;
  sourceCapturedAt: string;
  notes: string;
  projectId: string;
  clientId: string;
  repository: string;
  developerId: string;
  agentId: string;
  issueId: string;
  pullRequestId: string;
  environment: string;
  tags: string;
  finalizedAt: string;
  createdAt: string;
  updatedAt: string;
};

const COST_COLUMNS: CsvColumn<CostExportRow>[] = [
  { key: "id", header: "id" },
  { key: "periodStart", header: "periode_debut" },
  { key: "periodEnd", header: "periode_fin" },
  { key: "amount", header: "montant" },
  { key: "currency", header: "devise" },
  { key: "actuality", header: "actualite" },
  { key: "status", header: "statut" },
  { key: "sourceKind", header: "source_type" },
  { key: "sourceProvider", header: "source_fournisseur" },
  { key: "sourceExternalId", header: "source_reference" },
  { key: "sourceImportId", header: "source_import" },
  { key: "sourceRowNumber", header: "source_ligne" },
  { key: "sourceEnteredBy", header: "source_saisi_par" },
  { key: "sourceCapturedAt", header: "source_capture_le" },
  { key: "notes", header: "notes" },
  { key: "projectId", header: "projet_id" },
  { key: "clientId", header: "client_id" },
  { key: "repository", header: "depot" },
  { key: "developerId", header: "developpeur_id" },
  { key: "agentId", header: "agent_id" },
  { key: "issueId", header: "ticket_id" },
  { key: "pullRequestId", header: "demande_tiree_id" },
  { key: "environment", header: "environnement" },
  { key: "tags", header: "etiquettes" },
  { key: "finalizedAt", header: "valide_le" },
  { key: "createdAt", header: "cree_le" },
  { key: "updatedAt", header: "modifie_le" },
];

export async function exportCosts(user: SessionUser): Promise<ExportFile> {
  const rows = await getPrisma().costEntry.findMany({
    where: { workspaceId: user.workspace.id },
    orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    take: READ_LIMIT,
    select: {
      id: true, periodStart: true, periodEnd: true, amount: true, currency: true,
      actuality: true, status: true, sourceKind: true, sourceProvider: true,
      sourceExternalId: true, sourceImportId: true, sourceRowNumber: true,
      sourceEnteredBy: true, sourceCapturedAt: true, notes: true,
      projectId: true, clientId: true, repository: true, developerId: true,
      agentId: true, issueId: true, pullRequestId: true, environment: true,
      tags: true, finalizedAt: true, createdAt: true, updatedAt: true,
    },
  });
  const truncated = rows.length > EXPORT_ROW_LIMIT;
  const mapped = rows.slice(0, EXPORT_ROW_LIMIT).map<CostExportRow>((row) => ({
    id: row.id,
    periodStart: day(row.periodStart),
    periodEnd: day(row.periodEnd),
    amount: fixed(row.amount),
    currency: row.currency,
    actuality: row.actuality,
    status: row.status,
    sourceKind: row.sourceKind,
    sourceProvider: row.sourceProvider ?? "",
    sourceExternalId: row.sourceExternalId ?? "",
    sourceImportId: row.sourceImportId ?? "",
    sourceRowNumber: row.sourceRowNumber === null ? "" : String(row.sourceRowNumber),
    sourceEnteredBy: row.sourceEnteredBy ?? "",
    sourceCapturedAt: iso(row.sourceCapturedAt),
    notes: row.notes ?? "",
    projectId: row.projectId ?? "",
    clientId: row.clientId ?? "",
    repository: row.repository ?? "",
    developerId: row.developerId ?? "",
    agentId: row.agentId ?? "",
    issueId: row.issueId ?? "",
    pullRequestId: row.pullRequestId ?? "",
    environment: row.environment ?? "",
    tags: tagsCell(row.tags),
    finalizedAt: iso(row.finalizedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }));
  return {
    entity: "costs",
    csv: toCsv(mapped, COST_COLUMNS),
    fileName: "couts.csv",
    rowCount: mapped.length,
    truncated,
    scope: "all",
  };
}

type AllocationExportRow = {
  id: string; entryId: string; amount: string; currency: string;
  projectId: string; clientId: string; repository: string; developerId: string;
  agentId: string; issueId: string; pullRequestId: string; environment: string;
  tags: string; policyVersionId: string; policyMeasure: string;
  createdAt: string; updatedAt: string;
};

const ALLOCATION_COLUMNS: CsvColumn<AllocationExportRow>[] = [
  { key: "id", header: "id" },
  { key: "entryId", header: "cout_id" },
  { key: "amount", header: "montant" },
  { key: "currency", header: "devise" },
  { key: "projectId", header: "projet_id" },
  { key: "clientId", header: "client_id" },
  { key: "repository", header: "depot" },
  { key: "developerId", header: "developpeur_id" },
  { key: "agentId", header: "agent_id" },
  { key: "issueId", header: "ticket_id" },
  { key: "pullRequestId", header: "demande_tiree_id" },
  { key: "environment", header: "environnement" },
  { key: "tags", header: "etiquettes" },
  { key: "policyVersionId", header: "politique_version_id" },
  { key: "policyMeasure", header: "politique_mesure" },
  { key: "createdAt", header: "cree_le" },
  { key: "updatedAt", header: "modifie_le" },
];

export async function exportAllocations(user: SessionUser): Promise<ExportFile> {
  const rows = await getPrisma().costAllocation.findMany({
    where: { entry: { workspaceId: user.workspace.id } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: READ_LIMIT,
    select: {
      id: true, entryId: true, amount: true, projectId: true, clientId: true,
      repository: true, developerId: true, agentId: true, issueId: true,
      pullRequestId: true, environment: true, tags: true, policyVersionId: true,
      policyMeasure: true, createdAt: true, updatedAt: true,
      entry: { select: { currency: true } },
    },
  });
  const truncated = rows.length > EXPORT_ROW_LIMIT;
  const mapped = rows.slice(0, EXPORT_ROW_LIMIT).map<AllocationExportRow>((row) => ({
    id: row.id,
    entryId: row.entryId,
    amount: fixed(row.amount),
    currency: row.entry.currency,
    projectId: row.projectId ?? "",
    clientId: row.clientId ?? "",
    repository: row.repository ?? "",
    developerId: row.developerId ?? "",
    agentId: row.agentId ?? "",
    issueId: row.issueId ?? "",
    pullRequestId: row.pullRequestId ?? "",
    environment: row.environment ?? "",
    tags: tagsCell(row.tags),
    policyVersionId: row.policyVersionId ?? "",
    policyMeasure: row.policyMeasure ? row.policyMeasure.toString() : "",
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }));
  return {
    entity: "allocations",
    csv: toCsv(mapped, ALLOCATION_COLUMNS),
    fileName: "allocations.csv",
    rowCount: mapped.length,
    truncated,
    scope: "all",
  };
}

type ProjectExportRow = {
  id: string; clientId: string; name: string; billingModel: string;
  status: string; currency: string; startDate: string; endDate: string;
  notes: string; archivedAt: string; createdAt: string; updatedAt: string;
};

const PROJECT_COLUMNS: CsvColumn<ProjectExportRow>[] = [
  { key: "id", header: "id" },
  { key: "clientId", header: "client_id" },
  { key: "name", header: "nom" },
  { key: "billingModel", header: "mode_facturation" },
  { key: "status", header: "statut" },
  { key: "currency", header: "devise" },
  { key: "startDate", header: "debut" },
  { key: "endDate", header: "fin" },
  { key: "notes", header: "notes" },
  { key: "archivedAt", header: "archive_le" },
  { key: "createdAt", header: "cree_le" },
  { key: "updatedAt", header: "modifie_le" },
];

export async function exportProjects(user: SessionUser): Promise<ExportFile> {
  const rows = await getPrisma().project.findMany({
    where: { workspaceId: user.workspace.id },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: READ_LIMIT,
    select: {
      id: true, clientId: true, name: true, billingModel: true, status: true,
      currency: true, startDate: true, endDate: true, notes: true,
      archivedAt: true, createdAt: true, updatedAt: true,
    },
  });
  const truncated = rows.length > EXPORT_ROW_LIMIT;
  const mapped = rows.slice(0, EXPORT_ROW_LIMIT).map<ProjectExportRow>((row) => ({
    id: row.id,
    clientId: row.clientId ?? "",
    name: row.name,
    billingModel: row.billingModel,
    status: row.status,
    currency: row.currency,
    startDate: day(row.startDate),
    endDate: day(row.endDate),
    notes: row.notes ?? "",
    archivedAt: iso(row.archivedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }));
  return {
    entity: "projects",
    csv: toCsv(mapped, PROJECT_COLUMNS),
    fileName: "projets.csv",
    rowCount: mapped.length,
    truncated,
    scope: "all",
  };
}

type RevenueExportRow = {
  id: string; projectId: string; clientId: string; creditNoteForId: string;
  kind: string; currency: string; amount: string; issuedOn: string;
  dueOn: string; recognizedOn: string; recognizedAmount: string;
  notes: string; createdAt: string; updatedAt: string;
};

const REVENUE_COLUMNS: CsvColumn<RevenueExportRow>[] = [
  { key: "id", header: "id" },
  { key: "projectId", header: "projet_id" },
  { key: "clientId", header: "client_id" },
  { key: "creditNoteForId", header: "avoir_pour_id" },
  { key: "kind", header: "type" },
  { key: "currency", header: "devise" },
  { key: "amount", header: "montant" },
  { key: "issuedOn", header: "emis_le" },
  { key: "dueOn", header: "echeance" },
  { key: "recognizedOn", header: "reconnu_le" },
  { key: "recognizedAmount", header: "montant_reconnu" },
  { key: "notes", header: "notes" },
  { key: "createdAt", header: "cree_le" },
  { key: "updatedAt", header: "modifie_le" },
];

export async function exportRevenue(user: SessionUser): Promise<ExportFile> {
  const rows = await getPrisma().revenueDocument.findMany({
    where: { workspaceId: user.workspace.id },
    orderBy: [{ issuedOn: "desc" }, { id: "asc" }],
    take: READ_LIMIT,
    select: {
      id: true, projectId: true, clientId: true, creditNoteForId: true,
      kind: true, currency: true, amount: true, issuedOn: true, dueOn: true,
      recognizedOn: true, recognizedAmount: true, notes: true,
      createdAt: true, updatedAt: true,
    },
  });
  const truncated = rows.length > EXPORT_ROW_LIMIT;
  const mapped = rows.slice(0, EXPORT_ROW_LIMIT).map<RevenueExportRow>((row) => ({
    id: row.id,
    projectId: row.projectId,
    clientId: row.clientId ?? "",
    creditNoteForId: row.creditNoteForId ?? "",
    kind: row.kind,
    currency: row.currency,
    amount: fixed(row.amount),
    issuedOn: day(row.issuedOn),
    dueOn: day(row.dueOn),
    recognizedOn: day(row.recognizedOn),
    recognizedAmount: fixed(row.recognizedAmount),
    notes: row.notes ?? "",
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }));
  return {
    entity: "revenue",
    csv: toCsv(mapped, REVENUE_COLUMNS),
    fileName: "revenus.csv",
    rowCount: mapped.length,
    truncated,
    scope: "all",
  };
}

type AgentExportRow = {
  id: string; name: string; status: string; createdAt: string; updatedAt: string;
};

const AGENT_COLUMNS: CsvColumn<AgentExportRow>[] = [
  { key: "id", header: "id" },
  { key: "name", header: "nom" },
  { key: "status", header: "statut" },
  { key: "createdAt", header: "cree_le" },
  { key: "updatedAt", header: "modifie_le" },
];

export async function exportAgents(user: SessionUser): Promise<ExportFile> {
  const rows = await getPrisma().agent.findMany({
    where: { workspaceId: user.workspace.id },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: READ_LIMIT,
    select: { id: true, name: true, status: true, createdAt: true, updatedAt: true },
  });
  const truncated = rows.length > EXPORT_ROW_LIMIT;
  const mapped = rows.slice(0, EXPORT_ROW_LIMIT).map<AgentExportRow>((row) => ({
    id: row.id,
    name: row.name,
    status: row.status,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }));
  return {
    entity: "agents",
    csv: toCsv(mapped, AGENT_COLUMNS),
    fileName: "agents.csv",
    rowCount: mapped.length,
    truncated,
    scope: "all",
  };
}

type RecommendationExportRow = {
  id: string; userId: string; categoryId: string; currency: string;
  targetYear: string; targetMonth: string; formulaVersion: string;
  proposedAmount: string; previousAmount: string; status: string;
  evidence: string; budgetId: string; createdAt: string; decidedAt: string;
};

const RECOMMENDATION_COLUMNS: CsvColumn<RecommendationExportRow>[] = [
  { key: "id", header: "id" },
  { key: "userId", header: "membre_id" },
  { key: "categoryId", header: "categorie_id" },
  { key: "currency", header: "devise" },
  { key: "targetYear", header: "annee_cible" },
  { key: "targetMonth", header: "mois_cible" },
  { key: "formulaVersion", header: "version_formule" },
  { key: "proposedAmount", header: "montant_propose" },
  { key: "previousAmount", header: "montant_precedent" },
  { key: "status", header: "statut" },
  { key: "evidence", header: "preuves" },
  { key: "budgetId", header: "budget_id" },
  { key: "createdAt", header: "cree_le" },
  { key: "decidedAt", header: "decide_le" },
];

export async function exportRecommendations(user: SessionUser): Promise<ExportFile> {
  const rows = await getPrisma().budgetRecommendation.findMany({
    where: { workspaceId: user.workspace.id },
    orderBy: [{ decidedAt: "desc" }, { id: "asc" }],
    take: READ_LIMIT,
    select: {
      id: true, userId: true, categoryId: true, currency: true, targetYear: true,
      targetMonth: true, formulaVersion: true, proposedAmount: true,
      previousAmount: true, status: true, evidence: true, budgetId: true,
      createdAt: true, decidedAt: true,
    },
  });
  const truncated = rows.length > EXPORT_ROW_LIMIT;
  const mapped = rows.slice(0, EXPORT_ROW_LIMIT).map<RecommendationExportRow>((row) => ({
    id: row.id,
    userId: row.userId ?? "",
    categoryId: row.categoryId,
    currency: row.currency,
    targetYear: String(row.targetYear),
    targetMonth: String(row.targetMonth),
    formulaVersion: String(row.formulaVersion),
    proposedAmount: fixed(row.proposedAmount),
    previousAmount: fixed(row.previousAmount),
    status: row.status,
    evidence: JSON.stringify(row.evidence),
    budgetId: row.budgetId ?? "",
    createdAt: iso(row.createdAt),
    decidedAt: iso(row.decidedAt),
  }));
  return {
    entity: "recommendations",
    csv: toCsv(mapped, RECOMMENDATION_COLUMNS),
    fileName: "recommandations.csv",
    rowCount: mapped.length,
    truncated,
    scope: "all",
  };
}

/* -------------------------------------------------------------------------- */
/* Dispatch                                                                   */
/* -------------------------------------------------------------------------- */

export async function buildExport(
  entity: ExportEntity,
  user: SessionUser,
  params: URLSearchParams,
): Promise<ExportFile> {
  switch (entity) {
    case "transactions":
      return exportTransactions(user, params);
    case "properties":
      return exportProperties(user, params);
    case "budgets":
      return exportBudgets(user, params);
    case "goals":
      return exportGoals(user, params);
    case "alerts":
      return exportAlerts(user, params);
    case "costs":
      return exportCosts(user);
    case "allocations":
      return exportAllocations(user);
    case "projects":
      return exportProjects(user);
    case "revenue":
      return exportRevenue(user);
    case "agents":
      return exportAgents(user);
    case "recommendations":
      return exportRecommendations(user);
  }
}
