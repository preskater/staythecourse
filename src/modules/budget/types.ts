import type { Currency } from "@/lib/money";
import type {
  AccountType,
  CategoryKind,
  TransactionFormInitialValues,
  TransactionType,
} from "@/modules/budget/domain";
import type { WorkDayStatus } from "@/modules/budget/salary";
import type { RecordScope } from "@/modules/identity/scope";

/** The budget page's sub-sections, each a link so the choice lives in the URL (`?tab=`). */
export const BUDGET_TABS = [
  { id: "household", label: "Foyer" },
  { id: "operations", label: "Opérations" },
  { id: "analysis", label: "Analyse" },
  { id: "budgets", label: "Budgets" },
  { id: "report", label: "Suivi" },
  { id: "forecast", label: "Prévisions" },
  { id: "goals", label: "Objectifs" },
  { id: "loans", label: "Prêts" },
  { id: "salary", label: "Salaire" },
  { id: "accounts", label: "Comptes" },
] as const;

export type BudgetTab = (typeof BUDGET_TABS)[number]["id"];

/** The transaction filters of the budget page. */
export type BudgetFilterValues = {
  accountId?: string;
  categoryId?: string;
  type?: TransactionType;
  search?: string;
  /** `true` = only reconciled rows, `false` = only unchecked ones, absent = all. */
  reconciled?: boolean;
};

export type FilterShortcut = { label: string; href: string; active: boolean };

export type OperationsTableRow = {
  id: string;
  /** Strings-only row values, the same DTO the full form receives. */
  values: TransactionFormInitialValues;
  accountName: string;
  categoryName: string | null;
  typeLabel: string;
  amountLabel: string;
  dateLabel: string;
  isNegative: boolean;
  reconciled: boolean;
  /** "05/10/2026" when the line was checked, null otherwise. */
  reconciledLabel: string | null;
  externalRef: string | null;
  transferGroupId: string | null;
};

export type ManagedAccount = {
  id: string;
  name: string;
  type: AccountType;
  currency: Currency;
  /** Raw two-decimal string: Decimals do not cross the Server/Client boundary. */
  lowBalanceThreshold: string | null;
  archived: boolean;
  transactionCount: number;
  scope: RecordScope;
  /** The session may edit this row; a read-only account of another member may not. */
  canEdit: boolean;
  /** Only the creator moves the row between scopes. */
  canChangeScope: boolean;
};

export type ManagedCategory = {
  id: string;
  name: string;
  kind: CategoryKind;
  transactionCount: number;
  budgetCount: number;
  recurringCount: number;
};

export type GoalContributionRow = {
  id: string;
  amountLabel: string;
  dateLabel: string;
  note: string | null;
};

/** A clicked day, reduced to plain strings by the server. */
export type WorkCalendarDay = {
  /** `YYYY-MM-DD`. */
  date: string;
  status: WorkDayStatus;
  /** Decimal string, e.g. `"7.50"`. */
  hours: string;
};

export type MonthBalanceRow = {
  /** Calendar day, 1-based. */
  day: number;
  /** "01/10" — the axis label and the tooltip's heading. */
  label: string;
  recorded: number;
  echeances: number;
  simulated: number;
};
