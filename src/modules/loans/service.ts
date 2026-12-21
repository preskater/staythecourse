import Decimal from "decimal.js";
import { todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import type { Viewer } from "@/modules/identity/scope";
import { findProperty } from "@/modules/real-estate/repository";
import {
  groupLoansByCurrency,
  normaliseInsuranceFields,
  resolvePaymentDay,
  type LoanCurrencyGroup,
  type LoanSummary,
  type LoanWriteInput,
  type ValidatedLoanInput,
} from "./domain";
import {
  computeLoanReimbursement,
  loanScheduleFor,
  paymentCandidateWindow,
  rankPaymentCandidates,
  type LoanPaymentLink,
  type LoanReimbursement,
  type LoanScheduleResult,
  type PaymentCandidate,
} from "./reimbursement";
import {
  createLoan,
  findLoan,
  listLoanPayments,
  listLoanPaymentCandidates,
  listLoans,
  listWorkspaceLoanPayments,
  updateLoan,
  type LoanCreateInput,
  type LoanPaymentLinkWithLoan,
} from "./repository";

/**
 * Server-side assembly of a loan write (M21-01).
 *
 * The action owns the authorisation checks; this module turns a validated payload into
 * the exact row the repository writes. It resolves the optional property inside the
 * session's workspace, derives the payment day from the first due date when the owner
 * left it empty, and drops the insurance figures the chosen mode does not use.
 */

export type LoanServiceRefusal = { ok: false; field: string; message: string };

function refusal(field: string, message: string): LoanServiceRefusal {
  return { ok: false, field, message };
}

/** A validated form payload plus what the action already knows about the session. */
export type PrepareLoanInput = {
  workspaceId: string;
  values: ValidatedLoanInput;
  /** Whether the real-estate module is active in the session's workspace. */
  canLinkProperty: boolean;
  /** The property already attached, for an edit; `null` for a creation. */
  currentPropertyId?: string | null;
};

export type PreparedLoanWrite =
  | { ok: true; value: LoanWriteInput }
  | LoanServiceRefusal;

/**
 * Resolves a validated payload into a repository write.
 *
 * A browser identifier is never trusted: the property is re-read with the workspace
 * scope. Linking a *new* property needs the real-estate entitlement, while keeping the
 * existing link untouched works even if that module is later disabled.
 */
export async function prepareLoanWrite(
  input: PrepareLoanInput,
): Promise<PreparedLoanWrite> {
  const values = input.values;
  const currentPropertyId = input.currentPropertyId ?? null;

  if (values.propertyId !== null) {
    const unchanged = values.propertyId === currentPropertyId;

    if (!unchanged && !input.canLinkProperty) {
      return refusal(
        "propertyId",
        "Le module Immobilier doit être actif dans cet espace pour lier un bien à un prêt.",
      );
    }

    const property = await findProperty(input.workspaceId, values.propertyId);
    if (!property) {
      return refusal(
        "propertyId",
        "Bien introuvable dans cet espace : choisissez un bien existant.",
      );
    }
  }

  const insurance = normaliseInsuranceFields(values);

  return {
    ok: true,
    value: {
      label: values.label,
      lender: values.lender,
      notes: values.notes,
      purpose: values.purpose,
      currency: values.currency,
      initialPrincipal: values.initialPrincipal,
      annualRate: values.annualRate,
      termMonths: values.termMonths,
      startDate: values.startDate,
      firstDueDate: values.firstDueDate,
      paymentDay: resolvePaymentDay(values.firstDueDate, values.paymentDay),
      interestOnlyMonths: values.interestOnlyMonths,
      insuranceMode: values.insuranceMode,
      insuranceMonthlyAmount: insurance.insuranceMonthlyAmount,
      insuranceRate: insurance.insuranceRate,
      fees: values.fees,
      propertyId: values.propertyId,
      outstandingBalance: values.outstandingBalance,
      balanceAsOf: values.balanceAsOf,
    },
  };
}

export type LoanCreateOutcome =
  | { ok: true; id: string }
  | LoanServiceRefusal;

export async function createLoanForWorkspace(input: {
  workspaceId: string;
  userId: string;
  values: ValidatedLoanInput;
  canLinkProperty: boolean;
}): Promise<LoanCreateOutcome> {
  const prepared = await prepareLoanWrite({
    workspaceId: input.workspaceId,
    values: input.values,
    canLinkProperty: input.canLinkProperty,
  });

  if (!prepared.ok) {
    return prepared;
  }

  const write: LoanCreateInput = {
    workspaceId: input.workspaceId,
    userId: input.userId,
    ...prepared.value,
  };

  return { ok: true, id: (await createLoan(write)).id };
}

export type LoanUpdateOutcome = { ok: true } | LoanServiceRefusal;

export async function updateLoanForWorkspace(input: {
  workspaceId: string;
  loanId: string;
  currentPropertyId: string | null;
  values: ValidatedLoanInput;
  canLinkProperty: boolean;
}): Promise<LoanUpdateOutcome> {
  const prepared = await prepareLoanWrite({
    workspaceId: input.workspaceId,
    values: input.values,
    canLinkProperty: input.canLinkProperty,
    currentPropertyId: input.currentPropertyId,
  });

  if (!prepared.ok) {
    return prepared;
  }

  const updated = await updateLoan(input.workspaceId, input.loanId, prepared.value);
  if (!updated) {
    return refusal("id", "Prêt introuvable : il a peut-être été archivé ou supprimé entre-temps.");
  }

  return { ok: true };
}

export type LoanRegistryCurrencyGroup = LoanCurrencyGroup & {
  /**
   * Totals over the loans of this currency that have a computable schedule; `null`
   * when none does — an unknown total is never shown as zero.
   */
  totals: {
    principalReimbursed: Decimal;
    interestPaid: Decimal;
    insurancePaid: Decimal;
    remainingToPay: Decimal;
  } | null;
  scheduledLoanCount: number;
  unscheduledLoanCount: number;
};

/**
 * The registry's data: loans grouped by currency with their per-currency totals.
 *
 * Totals only add loans of the same currency; a loan without a computable schedule is
 * counted apart and never treated as zero. Links are read through the viewer so a
 * private transaction of another member cannot move a shared loan's figures.
 */
export async function listLoanGroups(viewer: Viewer): Promise<LoanRegistryCurrencyGroup[]> {
  const [loans, links] = await Promise.all([
    listLoans(viewer.workspaceId),
    listWorkspaceLoanPayments(viewer),
  ]);
  const linksByLoan = new Map<string, LoanPaymentLinkWithLoan[]>();
  for (const link of links) {
    const bucket = linksByLoan.get(link.loanId) ?? [];
    bucket.push(link);
    linksByLoan.set(link.loanId, bucket);
  }

  const today = todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  const groups = groupLoansByCurrency(loans);

  return groups.map((group) => {
    let scheduledLoanCount = 0;
    let unscheduledLoanCount = 0;
    let principalReimbursed = new Decimal(0);
    let interestPaid = new Decimal(0);
    let insurancePaid = new Decimal(0);
    let remainingToPay = new Decimal(0);

    for (const loan of group.loans) {
      const schedule = loanScheduleFor(loan);
      if (!schedule.ok) {
        unscheduledLoanCount += 1;
        continue;
      }

      scheduledLoanCount += 1;
      const reimbursement = computeLoanReimbursement({
        loan,
        schedule: schedule.schedule,
        links: linksByLoan.get(loan.id) ?? [],
        today,
      });
      principalReimbursed = principalReimbursed.plus(reimbursement.totals.principalReimbursed);
      interestPaid = interestPaid.plus(reimbursement.totals.interestPaid);
      insurancePaid = insurancePaid.plus(reimbursement.totals.insurancePaid);
      remainingToPay = remainingToPay.plus(reimbursement.totals.remainingToPay);
    }

    return {
      ...group,
      scheduledLoanCount,
      unscheduledLoanCount,
      totals:
        scheduledLoanCount === 0
          ? null
          : { principalReimbursed, interestPaid, insurancePaid, remainingToPay },
    };
  });
}

export type LoanDetailView = {
  loan: LoanSummary;
  schedule: LoanScheduleResult;
  reimbursement: LoanReimbursement | null;
  links: LoanPaymentLink[];
};

/**
 * Everything the loan detail page shows, scoped to the viewer's workspace.
 *
 * The loan is re-read with the workspace scope; links only include transactions the
 * viewer may read. A loan for which the engine cannot build a schedule still returns
 * its readable links so the owner can detach them.
 */
export async function readLoanDetail(input: {
  viewer: Viewer;
  loanId: string;
  today?: Date;
}): Promise<LoanDetailView | null> {
  const loan = await findLoan(input.viewer.workspaceId, input.loanId);
  if (!loan) {
    return null;
  }

  const links = await listLoanPayments(input.viewer, loan.id);
  const schedule = loanScheduleFor(loan);
  const reimbursement = schedule.ok
    ? computeLoanReimbursement({
        loan,
        schedule: schedule.schedule,
        links,
        today: input.today ?? todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE),
      })
    : null;

  return { loan, schedule, reimbursement, links };
}

/**
 * Suggestions for one period: transactions of the viewer's workspace, same currency,
 * outflow, inside the due-date window, not already linked to a loan and — unless the
 * owner asked for them — not transfers. Nothing is written.
 */
export async function suggestPaymentCandidates(input: {
  viewer: Viewer;
  loan: LoanSummary;
  period: { dueDate: Date; expected: { totalPayment: Decimal } };
  links: readonly LoanPaymentLink[];
  includeTransfers: boolean;
}): Promise<PaymentCandidate[]> {
  const window = paymentCandidateWindow(input.period.dueDate);
  const transactions = await listLoanPaymentCandidates(input.viewer, {
    currency: input.loan.currency,
    from: window.from,
    to: window.to,
    includeTransfers: input.includeTransfers,
  });

  return rankPaymentCandidates({
    transactions,
    currency: input.loan.currency,
    expectedTotal: input.period.expected.totalPayment,
    dueDate: input.period.dueDate,
    includeTransfers: input.includeTransfers,
    linkedTransactionIds: input.links.map((link) => link.transaction.id),
  });
}
