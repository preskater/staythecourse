import Decimal from "decimal.js";
import { getPrisma } from "@/lib/db";
import { assertCurrency, type Currency } from "@/lib/money";
import type { TransactionType } from "@/modules/budget/domain";
import { visibleTo, type Viewer } from "@/modules/identity/scope";
import type { AffordabilityTransaction } from "./affordability";
import type {
  LoanInsuranceMode,
  LoanPurpose,
  LoanSummary,
  LoanWriteInput,
} from "./domain";
import type { LoanPaymentLink, PaymentCandidate } from "./reimbursement";

/**
 * Loan persistence (M21-01).
 *
 * Every function takes the workspace identifier and filters on it: a loan from another
 * workspace reads as "not found", like an unknown one. Archived rows are read like any
 * other — the listing carries the flag — and the archive stamp is the only column a
 * soft deletion touches. Nothing here deletes a loan: a record that carries links or a
 * property reference stays in history.
 */

type DecimalLike = { toString(): string };

const LOAN_SELECT = {
  id: true,
  label: true,
  lender: true,
  notes: true,
  purpose: true,
  currency: true,
  initialPrincipal: true,
  annualRate: true,
  termMonths: true,
  startDate: true,
  firstDueDate: true,
  paymentDay: true,
  interestOnlyMonths: true,
  insuranceMode: true,
  insuranceMonthlyAmount: true,
  insuranceRate: true,
  fees: true,
  propertyId: true,
  endDate: true,
  legacyPropertyLoanId: true,
  recordedPaymentAmount: true,
  recordedInsuranceAmount: true,
  outstandingBalance: true,
  balanceAsOf: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
  property: { select: { name: true } },
} as const;

type LoanRow = {
  id: string;
  label: string;
  lender: string | null;
  notes: string | null;
  purpose: string;
  currency: string;
  initialPrincipal: DecimalLike;
  annualRate: DecimalLike | null;
  termMonths: number | null;
  startDate: Date | null;
  firstDueDate: Date | null;
  paymentDay: number | null;
  interestOnlyMonths: number;
  insuranceMode: string | null;
  insuranceMonthlyAmount: DecimalLike | null;
  insuranceRate: DecimalLike | null;
  fees: DecimalLike | null;
  propertyId: string | null;
  endDate: Date | null;
  legacyPropertyLoanId: string | null;
  recordedPaymentAmount: DecimalLike | null;
  recordedInsuranceAmount: DecimalLike | null;
  outstandingBalance: DecimalLike | null;
  balanceAsOf: Date | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  property: { name: string } | null;
};

function decimal(value: DecimalLike | null): Decimal | null {
  return value === null ? null : new Decimal(value.toString());
}

function toLoanSummary(row: LoanRow): LoanSummary {
  return {
    id: row.id,
    label: row.label,
    lender: row.lender,
    notes: row.notes,
    purpose: row.purpose as LoanPurpose,
    currency: assertCurrency(row.currency),
    initialPrincipal: new Decimal(row.initialPrincipal.toString()),
    annualRate: decimal(row.annualRate),
    termMonths: row.termMonths,
    startDate: row.startDate,
    firstDueDate: row.firstDueDate,
    paymentDay: row.paymentDay,
    interestOnlyMonths: row.interestOnlyMonths,
    insuranceMode: row.insuranceMode as LoanInsuranceMode | null,
    insuranceMonthlyAmount: decimal(row.insuranceMonthlyAmount),
    insuranceRate: decimal(row.insuranceRate),
    fees: decimal(row.fees),
    propertyId: row.propertyId,
    propertyName: row.property?.name ?? null,
    endDate: row.endDate,
    legacyPropertyLoanId: row.legacyPropertyLoanId,
    recordedPaymentAmount: decimal(row.recordedPaymentAmount),
    recordedInsuranceAmount: decimal(row.recordedInsuranceAmount),
    outstandingBalance: decimal(row.outstandingBalance),
    balanceAsOf: row.balanceAsOf,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Every loan of the workspace, archived ones included, active first. */
export async function listLoans(workspaceId: string): Promise<LoanSummary[]> {
  const rows = await getPrisma().loan.findMany({
    where: { workspaceId },
    orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { label: "asc" }],
    select: LOAN_SELECT,
  });

  return rows.map(toLoanSummary);
}

/**
 * The active loans a selection form may offer. An archived loan stays readable in
 * history but never appears in a picker, so it cannot be attached to a new record.
 */
export async function listSelectableLoans(workspaceId: string): Promise<LoanSummary[]> {
  const rows = await getPrisma().loan.findMany({
    where: { workspaceId, archivedAt: null },
    orderBy: { label: "asc" },
    select: LOAN_SELECT,
  });

  return rows.map(toLoanSummary);
}

/** One loan by identifier, archived ones included; a foreign id reads as not found. */
export async function findLoan(
  workspaceId: string,
  loanId: string,
): Promise<LoanSummary | null> {
  const row = await getPrisma().loan.findFirst({
    where: { id: loanId, workspaceId },
    select: LOAN_SELECT,
  });

  return row ? toLoanSummary(row) : null;
}

export type LoanCreateInput = LoanWriteInput & {
  workspaceId: string;
  /** Legacy author column; nullable by design. */
  userId?: string | null;
};

/** Amounts are stored as exact two-decimal strings, rates with at most four decimals. */
function amountData(value: Decimal | null): string | null {
  return value === null ? null : value.toFixed(2);
}

function rateData(value: Decimal | null): string | null {
  return value === null ? null : value.toFixed(4);
}

function toLoanData(input: LoanWriteInput) {
  return {
    label: input.label.trim(),
    lender: input.lender,
    notes: input.notes,
    purpose: input.purpose,
    currency: input.currency,
    initialPrincipal: input.initialPrincipal.toFixed(2),
    annualRate: rateData(input.annualRate),
    termMonths: input.termMonths,
    startDate: input.startDate,
    firstDueDate: input.firstDueDate,
    paymentDay: input.paymentDay,
    interestOnlyMonths: input.interestOnlyMonths,
    insuranceMode: input.insuranceMode,
    insuranceMonthlyAmount: amountData(input.insuranceMonthlyAmount),
    insuranceRate: rateData(input.insuranceRate),
    fees: amountData(input.fees),
    propertyId: input.propertyId,
    outstandingBalance: amountData(input.outstandingBalance),
    balanceAsOf: input.balanceAsOf,
    ...("endDate" in input ? { endDate: input.endDate ?? null } : {}),
    ...("recordedPaymentAmount" in input
      ? { recordedPaymentAmount: amountData(input.recordedPaymentAmount ?? null) }
      : {}),
    ...("recordedInsuranceAmount" in input
      ? { recordedInsuranceAmount: amountData(input.recordedInsuranceAmount ?? null) }
      : {}),
  };
}

export async function createLoan(input: LoanCreateInput): Promise<{ id: string }> {
  return getPrisma().loan.create({
    data: {
      workspaceId: input.workspaceId,
      userId: input.userId ?? null,
      ...toLoanData(input),
    },
    select: { id: true },
  });
}

/**
 * Updates workspace-scoped non-archived only: a loan from another workspace or an
 * archived loan matches nothing (an archived loan must be restored first).
 */
export async function updateLoan(
  workspaceId: string,
  loanId: string,
  input: LoanWriteInput,
): Promise<boolean> {
  const { count } = await getPrisma().loan.updateMany({
    where: { id: loanId, workspaceId, archivedAt: null },
    data: toLoanData(input),
  });

  return count === 1;
}

/**
 * Archives or restores a loan.
 *
 * Only the stamp changes: every field, the property link and the history stay.
 * Restoring clears the stamp, which makes the loan selectable again.
 */
export async function setLoanArchived(
  workspaceId: string,
  loanId: string,
  archived: boolean,
): Promise<boolean> {
  const { count } = await getPrisma().loan.updateMany({
    where: { id: loanId, workspaceId },
    data: { archivedAt: archived ? new Date() : null },
  });

  return count === 1;
}

/**
 * Loans of the workspace for the CSV export (M21-07): archived rows included, bounded
 * by `take`, optionally windowed on the loan start date (`from` inclusive, `to`
 * exclusive — the caller's `readWindow` converts the inclusive end day).
 */
export async function listLoansForExport(
  workspaceId: string,
  options: { from?: Date; to?: Date; take?: number } = {},
): Promise<LoanSummary[]> {
  const rows = await getPrisma().loan.findMany({
    where: {
      workspaceId,
      ...(options.from || options.to
        ? {
            startDate: {
              ...(options.from ? { gte: options.from } : {}),
              ...(options.to ? { lt: options.to } : {}),
            },
          }
        : {}),
    },
    orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { label: "asc" }, { id: "asc" }],
    ...(options.take ? { take: options.take } : {}),
    select: LOAN_SELECT,
  });

  return rows.map(toLoanSummary);
}

/**
 * Non-archived registry loans attached to a property (M21-06).
 *
 * Archived loans leave the property financing list and its totals while staying in
 * the registry's history. An optional `propertyId` narrows the read to one property.
 */
export async function listPropertyLoans(
  workspaceId: string,
  options: { propertyId?: string } = {},
): Promise<LoanSummary[]> {
  const rows = await getPrisma().loan.findMany({
    where: {
      workspaceId,
      archivedAt: null,
      propertyId: options.propertyId ?? { not: null },
    },
    orderBy: [{ propertyId: "asc" }, { label: "asc" }],
    select: LOAN_SELECT,
  });

  return rows.map(toLoanSummary);
}

/**
 * Archives a property-backed loan of the workspace — the property page's delete
 * gesture (M21-06). Never hard-deletes, and never touches a loan without a property.
 */
export async function archivePropertyLoan(
  workspaceId: string,
  loanId: string,
): Promise<boolean> {
  const { count } = await getPrisma().loan.updateMany({
    where: { id: loanId, workspaceId, propertyId: { not: null }, archivedAt: null },
    data: { archivedAt: new Date() },
  });

  return count === 1;
}

/**
 * Loan payment links (M21-03).
 *
 * A link never carries money of its own: it joins a loan to a budget transaction.
 * Every read and delete is scoped to the loan's workspace **and** to a transaction
 * (and account) the viewer may read, so another member's private operation neither
 * appears on the page nor can be detached through it.
 */

const LOAN_PAYMENT_SELECT = {
  id: true,
  loanId: true,
  periodIndex: true,
  transaction: {
    select: {
      id: true,
      label: true,
      amount: true,
      currency: true,
      operationDate: true,
      accountId: true,
      type: true,
      account: { select: { name: true } },
    },
  },
} as const;

type LoanPaymentRow = {
  id: string;
  loanId: string;
  periodIndex: number | null;
  transaction: {
    id: string;
    label: string;
    amount: DecimalLike;
    currency: string;
    operationDate: Date;
    accountId: string;
    type: string;
    account: { name: string } | null;
  };
};

export type LoanPaymentLinkWithLoan = LoanPaymentLink & { loanId: string };

function toLoanPaymentLink(row: LoanPaymentRow): LoanPaymentLink {
  return {
    id: row.id,
    periodIndex: row.periodIndex,
    transaction: {
      id: row.transaction.id,
      label: row.transaction.label,
      amount: new Decimal(row.transaction.amount.toString()),
      currency: assertCurrency(row.transaction.currency),
      operationDate: row.transaction.operationDate,
      accountId: row.transaction.accountId,
      accountName: row.transaction.account?.name ?? null,
      type: row.transaction.type as TransactionType,
    },
  };
}

/** The link filter shared by every read: workspace through the loan, visibility through the transaction. */
function loanPaymentWhere(viewer: Viewer) {
  return {
    loan: { workspaceId: viewer.workspaceId },
    transaction: {
      workspaceId: viewer.workspaceId,
      AND: [visibleTo(viewer), { account: visibleTo(viewer) }],
    },
  };
}

/** Links attached to one loan that the viewer may read, oldest operation first. */
export async function listLoanPayments(
  viewer: Viewer,
  loanId: string,
): Promise<LoanPaymentLink[]> {
  const rows = await getPrisma().loanPayment.findMany({
    where: { loanId, ...loanPaymentWhere(viewer) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: LOAN_PAYMENT_SELECT,
  });

  return rows.map(toLoanPaymentLink);
}

/** Every visible link of the workspace's loans, for the per-currency registry totals. */
export async function listWorkspaceLoanPayments(
  viewer: Viewer,
): Promise<LoanPaymentLinkWithLoan[]> {
  const rows = await getPrisma().loanPayment.findMany({
    where: loanPaymentWhere(viewer),
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: LOAN_PAYMENT_SELECT,
  });

  return rows.map((row) => ({ ...toLoanPaymentLink(row), loanId: row.loanId }));
}

/** One link by identifier, readable by the viewer; a foreign link reads as not found. */
export async function findLoanPayment(
  viewer: Viewer,
  loanId: string,
  paymentId: string,
): Promise<LoanPaymentLink | null> {
  const row = await getPrisma().loanPayment.findFirst({
    where: { id: paymentId, loanId, ...loanPaymentWhere(viewer) },
    select: LOAN_PAYMENT_SELECT,
  });

  return row ? toLoanPaymentLink(row) : null;
}

/**
 * Creates the link. Callers have already re-read the loan and the transaction inside
 * the session's workspace; the unique `transactionId` is the last guard against two
 * loans claiming the same payment.
 */
export async function createLoanPayment(input: {
  loanId: string;
  transactionId: string;
  periodIndex: number;
}): Promise<{ id: string }> {
  return getPrisma().loanPayment.create({
    data: {
      loanId: input.loanId,
      transactionId: input.transactionId,
      periodIndex: input.periodIndex,
    },
    select: { id: true },
  });
}

/**
 * Removes the link only — the transaction stays in the budget. Scoped to the
 * viewer's workspace, a readable transaction and a non-archived loan (an archived
 * loan is read-only).
 */
export async function deleteLoanPayment(
  viewer: Viewer,
  input: { loanId: string; paymentId: string },
): Promise<boolean> {
  const { count } = await getPrisma().loanPayment.deleteMany({
    where: {
      id: input.paymentId,
      loanId: input.loanId,
      loan: { workspaceId: viewer.workspaceId, archivedAt: null },
      transaction: {
        workspaceId: viewer.workspaceId,
        AND: [visibleTo(viewer), { account: visibleTo(viewer) }],
      },
    },
  });

  return count === 1;
}

/**
 * Outflow transactions that can be suggested for one period.
 *
 * Restricted in the query to the workspace, visible transactions and accounts, the
 * loan's currency, negative amounts and the due-date window, and excluding any
 * transaction already linked to a loan. Transfers stay out unless the owner asked
 * for them explicitly.
 */
export async function listLoanPaymentCandidates(
  viewer: Viewer,
  options: {
    currency: Currency;
    from: Date;
    to: Date;
    includeTransfers: boolean;
  },
): Promise<PaymentCandidate[]> {
  const rows = await getPrisma().transaction.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      AND: [visibleTo(viewer), { account: visibleTo(viewer) }],
      currency: options.currency,
      amount: { lt: 0 },
      operationDate: { gte: options.from, lte: options.to },
      ...(options.includeTransfers ? {} : { type: { not: "TRANSFER" } }),
      loanPayment: { is: null },
    },
    orderBy: [{ operationDate: "desc" }, { id: "asc" }],
    select: {
      id: true,
      label: true,
      amount: true,
      currency: true,
      operationDate: true,
      accountId: true,
      type: true,
      account: { select: { name: true } },
    },
  });

  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    amount: new Decimal(row.amount.toString()),
    currency: assertCurrency(row.currency),
    operationDate: row.operationDate,
    accountId: row.accountId,
    accountName: row.account?.name ?? null,
    type: row.type as TransactionType,
  }));
}

/**
 * Transactions of the three complete months an affordability assessment reads
 * (M21-05).
 *
 * Same visibility as the budget: the viewer's readable transactions on readable
 * accounts, in the assessed currency only. Paired internal transfers
 * (`transferGroupId`) and transactions already linked to a loan (`LoanPayment`) are
 * excluded at the query level — debt service is not counted twice and internal
 * movements are neither income nor expenses. Property cashflows are never read here:
 * a linked cashflow is counted once through its transaction.
 */
export async function listAffordabilityTransactions(
  viewer: Viewer,
  options: { currency: Currency; from: Date; to: Date },
): Promise<AffordabilityTransaction[]> {
  const rows = await getPrisma().transaction.findMany({
    where: {
      workspaceId: viewer.workspaceId,
      AND: [visibleTo(viewer), { account: visibleTo(viewer) }],
      currency: options.currency,
      operationDate: { gte: options.from, lt: options.to },
      transferGroupId: null,
      loanPayment: { is: null },
    },
    orderBy: [{ operationDate: "asc" }, { id: "asc" }],
    select: {
      type: true,
      amount: true,
      currency: true,
      operationDate: true,
      transferGroupId: true,
    },
  });

  return rows.map((row) => ({
    type: row.type as TransactionType,
    amount: new Decimal(row.amount.toString()),
    currency: assertCurrency(row.currency),
    operationDate: row.operationDate,
    transferGroupId: row.transferGroupId,
  }));
}
