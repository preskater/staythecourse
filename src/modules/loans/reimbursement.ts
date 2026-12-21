import Decimal from "decimal.js";
import { z } from "zod";
import type { TransactionType } from "@/modules/budget/domain";
import type { Currency } from "@/lib/money";
import {
  InvalidLoanTermsError,
  amortiseLoan,
  type AmortisationSchedule,
  type LoanTerms,
} from "./amortisation";
import { resolvePaymentDay, type LoanSummary } from "./domain";

/**
 * Loan reimbursement reconciliation (M21-03).
 *
 * Pure computation: the scheduled instalment comes from the amortisation engine
 * (M21-02), the actual payment comes from a linked budget transaction, and the gap
 * between the two is shown as such. Nothing here writes, matches automatically or
 * edits a transaction.
 *
 * Rules, documented because an undocumented indicator is not verifiable:
 *
 * - **Complete terms.** A schedule needs a rate, a term, a first due date and an
 *   insurance mode with its parameter; missing values are reported by name, never
 *   treated as zero. A missing `fees` figure does not block the schedule: fees never
 *   change a period row, and this module computes no TAEG. Values the engine rejects
 *   are reported as "invalid", distinct from a missing field.
 * - **Sign convention.** Transactions keep their stored sign (an outflow is
 *   negative); reconciliation compares magnitudes (`abs(amount)`) and never flips a
 *   stored sign. Only an outflow (negative amount) can be linked to an instalment.
 * - **Status** (derived, never stored). For each scheduled period, the linked
 *   magnitude total is compared with the expected total (interest + principal +
 *   insurance) to the cent:
 *   - `PAID` — equal;
 *   - `PARTIAL` — lower;
 *   - `OVERPAID` — higher;
 *   - `MISSING` — nothing linked and the due date is strictly before today's owner
 *     calendar day (`todayDateOnly`);
 *   - `UPCOMING` — nothing linked and the due date is today or later.
 *   Only scheduled periods exist here, so no month before the first due date or after
 *   the last period is ever labelled missing.
 * - **Attribution.** For `PAID` and `OVERPAID`, the period counts its full scheduled
 *   interest, insurance and principal; the excess above the expected total is shown
 *   but is never applied to later periods (early repayment is out of scope). For
 *   `PARTIAL`, the linked total is imputed in order — interest, then insurance, then
 *   principal — each capped at its scheduled amount.
 * - **Totals.** Capital remboursé = sum of attributed principal; intérêts payés and
 *   assurance payée = sum of attributed interest and insurance; reste à payer =
 *   initial principal − capital remboursé (never negative). One currency, never
 *   converted.
 * - **Two outstanding balances, never merged.** The computed balance (initial
 *   principal minus attributed principal) and the recorded snapshot
 *   (`outstandingBalance` / `balanceAsOf`) are returned side by side with their
 *   signed discrepancy (`computed − recorded`) when a snapshot exists; without a
 *   snapshot the discrepancy is `null`.
 * - **Unassigned links.** A link whose `periodIndex` is null, out of the schedule
 *   range, or whose transaction is in another currency (after a loan currency edit)
 *   is returned in `unassignedLinks`: it counts in no status or total and stays
 *   visible so the owner can detach it.
 * - **Candidates.** Suggestions are filtered server-side (workspace, visibility,
 *   same currency, outflow, due-date window, not already linked). Internal transfers
 *   are excluded by default; the owner can ask for them explicitly (`includeTransfers`)
 *   because some loans are paid by a transfer out of a joint account. Ranking puts
 *   the smallest amount difference first, then the smallest date difference, and
 *   caps the list; nothing is ever linked without a confirmation.
 */

export const LOAN_PAYMENT_STATUSES = [
  "PAID",
  "PARTIAL",
  "OVERPAID",
  "MISSING",
  "UPCOMING",
] as const;

export type LoanPaymentStatus = (typeof LOAN_PAYMENT_STATUSES)[number];

export const LOAN_PAYMENT_STATUS_LABELS: Record<LoanPaymentStatus, string> = {
  PAID: "Payé",
  PARTIAL: "Partiel",
  OVERPAID: "Trop-perçu",
  MISSING: "Manquant",
  UPCOMING: "À venir",
};

export const PAYMENT_CANDIDATE_WINDOW_DAYS = 45;
export const PAYMENT_CANDIDATE_LIMIT = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

export type LoanPaymentTransaction = {
  id: string;
  label: string;
  /** Signed amount in the account currency; an outflow is negative. */
  amount: Decimal;
  currency: Currency;
  operationDate: Date;
  accountId: string;
  accountName: string | null;
  type: TransactionType;
};

export type LoanPaymentLink = {
  id: string;
  periodIndex: number | null;
  transaction: LoanPaymentTransaction;
};

export type PaymentCandidate = LoanPaymentTransaction;

export type LoanScheduleResult =
  | { ok: true; schedule: AmortisationSchedule }
  | { ok: false; reason: "MISSING_TERMS"; missing: string[] }
  | { ok: false; reason: "INVALID_TERMS"; message: string };

/**
 * Builds the engine terms from a stored loan, or names what is missing.
 *
 * `fees` defaults to 0 only when unrecorded: fees do not participate in any period
 * row, and this module displays no total cost or effective rate.
 */
export function loanScheduleFor(loan: LoanSummary): LoanScheduleResult {
  const missing: string[] = [];

  if (loan.annualRate === null) {
    missing.push("taux annuel");
  }
  if (loan.termMonths === null) {
    missing.push("durée");
  }
  if (loan.firstDueDate === null) {
    missing.push("première échéance");
  }
  switch (loan.insuranceMode) {
    case null:
      missing.push("assurance");
      break;
    case "FIXED_MONTHLY":
      if (loan.insuranceMonthlyAmount === null) {
        missing.push("montant d'assurance");
      }
      break;
    case "RATE_OF_PRINCIPAL":
    case "RATE_OF_BALANCE":
      if (loan.insuranceRate === null) {
        missing.push("taux d'assurance");
      }
      break;
    case "NONE":
      break;
  }

  if (
    missing.length > 0 ||
    loan.annualRate === null ||
    loan.termMonths === null ||
    loan.firstDueDate === null ||
    loan.insuranceMode === null
  ) {
    return { ok: false, reason: "MISSING_TERMS", missing };
  }

  const paymentDay = resolvePaymentDay(loan.firstDueDate, loan.paymentDay);
  if (paymentDay === null) {
    return { ok: false, reason: "MISSING_TERMS", missing: ["jour de paiement"] };
  }

  const terms: LoanTerms = {
    initialPrincipal: loan.initialPrincipal,
    annualRate: loan.annualRate,
    termMonths: loan.termMonths,
    firstDueDate: loan.firstDueDate,
    paymentDay,
    interestOnlyMonths: loan.interestOnlyMonths,
    insuranceMode: loan.insuranceMode,
    insuranceMonthlyAmount: loan.insuranceMonthlyAmount,
    insuranceRate: loan.insuranceRate,
    fees: loan.fees ?? new Decimal(0),
    currency: loan.currency,
  };

  try {
    return { ok: true, schedule: amortiseLoan(terms) };
  } catch (error) {
    if (error instanceof InvalidLoanTermsError) {
      return { ok: false, reason: "INVALID_TERMS", message: error.message };
    }
    throw error;
  }
}

export type ReimbursementPeriod = {
  index: number;
  dueDate: Date;
  interestOnly: boolean;
  expected: {
    interest: Decimal;
    principal: Decimal;
    insurance: Decimal;
    totalPayment: Decimal;
  };
  links: LoanPaymentLink[];
  /** Sum of linked magnitudes; `0.00` when nothing is linked. */
  linkedTotal: Decimal;
  status: LoanPaymentStatus;
  /** Scheduled components attributed to the linked payments. */
  paid: {
    interest: Decimal;
    insurance: Decimal;
    principal: Decimal;
  };
  /** Linked amount above the expected total; `0.00` unless overpaid. */
  excess: Decimal;
};

export type ReimbursementTotals = {
  principalReimbursed: Decimal;
  interestPaid: Decimal;
  insurancePaid: Decimal;
  remainingToPay: Decimal;
};

export type OutstandingComparison = {
  computed: Decimal;
  recorded: Decimal | null;
  balanceAsOf: Date | null;
  /** `computed − recorded`, or `null` when no snapshot was recorded. */
  discrepancy: Decimal | null;
};

export type LoanReimbursement = {
  periods: ReimbursementPeriod[];
  totals: ReimbursementTotals;
  outstanding: OutstandingComparison;
  unassignedLinks: LoanPaymentLink[];
};

function byOperationDate(left: LoanPaymentLink, right: LoanPaymentLink): number {
  return (
    left.transaction.operationDate.getTime() - right.transaction.operationDate.getTime() ||
    left.transaction.id.localeCompare(right.transaction.id)
  );
}

function cap(remaining: Decimal, component: Decimal): Decimal {
  return remaining.lessThan(component) ? remaining : component;
}

function statusOf(
  linkedTotal: Decimal,
  expectedTotal: Decimal,
  hasLinks: boolean,
  dueDate: Date,
  today: Date,
): LoanPaymentStatus {
  if (hasLinks) {
    const comparison = linkedTotal.comparedTo(expectedTotal);
    if (comparison === 0) {
      return "PAID";
    }
    return comparison < 0 ? "PARTIAL" : "OVERPAID";
  }

  return dueDate.getTime() < today.getTime() ? "MISSING" : "UPCOMING";
}

/**
 * Reconciles one loan's schedule with its linked transactions.
 *
 * `today` is the owner's calendar day at UTC midnight (`todayDateOnly`). Links must
 * already be filtered to what the viewer may read and to the loan's workspace; a
 * cross-currency link is still moved to `unassignedLinks` here.
 */
export function computeLoanReimbursement(input: {
  loan: Pick<
    LoanSummary,
    "initialPrincipal" | "currency" | "outstandingBalance" | "balanceAsOf"
  >;
  schedule: AmortisationSchedule;
  links: readonly LoanPaymentLink[];
  today: Date;
}): LoanReimbursement {
  const { loan, schedule, today } = input;
  const periodCount = schedule.periods.length;
  const unassignedLinks: LoanPaymentLink[] = [];
  const linksByPeriod = new Map<number, LoanPaymentLink[]>();

  for (const link of input.links) {
    const index = link.periodIndex;
    const assignable =
      index !== null &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < periodCount &&
      link.transaction.currency === loan.currency;

    if (!assignable) {
      unassignedLinks.push(link);
      continue;
    }

    const bucket = linksByPeriod.get(index) ?? [];
    bucket.push(link);
    linksByPeriod.set(index, bucket);
  }

  let principalReimbursed = new Decimal(0);
  let interestPaid = new Decimal(0);
  let insurancePaid = new Decimal(0);

  const periods: ReimbursementPeriod[] = schedule.periods.map((period) => {
    const links = (linksByPeriod.get(period.index) ?? []).sort(byOperationDate);
    const expected = {
      interest: period.interest,
      insurance: period.insurance,
      principal: period.principal,
      totalPayment: period.totalPayment,
    };
    const linkedTotal = links.reduce(
      (total, link) => total.plus(link.transaction.amount.abs()),
      new Decimal(0),
    );
    const status = statusOf(linkedTotal, expected.totalPayment, links.length > 0, period.dueDate, today);

    let paid: ReimbursementPeriod["paid"];
    let excess: Decimal;

    if (status === "PAID" || status === "OVERPAID") {
      paid = {
        interest: expected.interest,
        insurance: expected.insurance,
        principal: expected.principal,
      };
      excess = linkedTotal.minus(expected.totalPayment);
    } else if (status === "PARTIAL") {
      let remaining = linkedTotal;
      const interest = cap(remaining, expected.interest);
      remaining = remaining.minus(interest);
      const insurance = cap(remaining, expected.insurance);
      remaining = remaining.minus(insurance);
      const principal = cap(remaining, expected.principal);
      paid = { interest, insurance, principal };
      excess = new Decimal(0);
    } else {
      paid = {
        interest: new Decimal(0),
        insurance: new Decimal(0),
        principal: new Decimal(0),
      };
      excess = new Decimal(0);
    }

    interestPaid = interestPaid.plus(paid.interest);
    insurancePaid = insurancePaid.plus(paid.insurance);
    principalReimbursed = principalReimbursed.plus(paid.principal);

    return {
      index: period.index,
      dueDate: period.dueDate,
      interestOnly: period.interestOnly,
      expected,
      links,
      linkedTotal,
      status,
      paid,
      excess,
    };
  });

  const remainingToPay = loan.initialPrincipal.minus(principalReimbursed);
  const recorded = loan.outstandingBalance;

  return {
    periods,
    totals: {
      principalReimbursed,
      interestPaid,
      insurancePaid,
      remainingToPay,
    },
    outstanding: {
      computed: remainingToPay,
      recorded,
      balanceAsOf: loan.balanceAsOf,
      discrepancy: recorded === null ? null : remainingToPay.minus(recorded),
    },
    unassignedLinks: unassignedLinks.sort(byOperationDate),
  };
}

/** The date window a period proposes around its due date. */
export function paymentCandidateWindow(dueDate: Date): { from: Date; to: Date } {
  return {
    from: new Date(dueDate.getTime() - PAYMENT_CANDIDATE_WINDOW_DAYS * DAY_MS),
    to: new Date(dueDate.getTime() + PAYMENT_CANDIDATE_WINDOW_DAYS * DAY_MS),
  };
}

/**
 * Filters and ranks suggested transactions for one scheduled period.
 *
 * Currency, outflow, transfer flag, date window and already-linked transactions are
 * checked again here so a caller can never widen the list by mistake. Ordering is
 * deterministic: smallest amount difference, then smallest date difference, then
 * most recent operation, then identifier.
 */
export function rankPaymentCandidates(input: {
  transactions: readonly PaymentCandidate[];
  currency: Currency;
  expectedTotal: Decimal;
  dueDate: Date;
  includeTransfers: boolean;
  linkedTransactionIds: readonly string[];
}): PaymentCandidate[] {
  const linked = new Set(input.linkedTransactionIds);
  const window = paymentCandidateWindow(input.dueDate);

  const amountDifference = (candidate: PaymentCandidate): Decimal =>
    candidate.amount.abs().minus(input.expectedTotal).abs();

  return input.transactions
    .filter((transaction) => {
      if (linked.has(transaction.id)) {
        return false;
      }
      if (transaction.currency !== input.currency) {
        return false;
      }
      if (!transaction.amount.lessThan(0)) {
        return false;
      }
      if (!input.includeTransfers && transaction.type === "TRANSFER") {
        return false;
      }
      const time = transaction.operationDate.getTime();
      return time >= window.from.getTime() && time <= window.to.getTime();
    })
    .sort((left, right) => {
      const byAmount = amountDifference(left).comparedTo(amountDifference(right));
      if (byAmount !== 0) {
        return byAmount;
      }
      const leftDays = Math.abs(left.operationDate.getTime() - input.dueDate.getTime());
      const rightDays = Math.abs(right.operationDate.getTime() - input.dueDate.getTime());
      if (leftDays !== rightDays) {
        return leftDays - rightDays;
      }
      return (
        right.operationDate.getTime() - left.operationDate.getTime() ||
        left.id.localeCompare(right.id)
      );
    })
    .slice(0, PAYMENT_CANDIDATE_LIMIT);
}

export const loanPaymentLinkInputSchema = z.object({
  loanId: z.string().trim().min(1, "Prêt manquant."),
  transactionId: z.string().trim().min(1, "Transaction manquante."),
  periodIndex: z
    .number()
    .int("L'échéance doit être un nombre entier.")
    .min(0, "L'échéance est invalide."),
});

export type LoanPaymentLinkInput = z.input<typeof loanPaymentLinkInputSchema>;

export const loanPaymentUnlinkInputSchema = z.object({
  loanId: z.string().trim().min(1, "Prêt manquant."),
  paymentId: z.string().trim().min(1, "Paiement manquant."),
});

export type LoanPaymentUnlinkInput = z.input<typeof loanPaymentUnlinkInputSchema>;
