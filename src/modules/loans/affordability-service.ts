import Decimal from "decimal.js";
import { toDateOnlyString, todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import type { Viewer } from "@/modules/identity/scope";
import {
  affordabilityMonthWindow,
  assessLoanAffordability,
  buildAffordabilityMonths,
  loanDebtServiceForMonth,
  type AffordabilityResult,
  type LoanDebtServiceResult,
} from "./affordability";
import type { AmortisationSchedule, LoanTerms } from "./amortisation";
import { listAffordabilityTransactions, listLoans } from "./repository";

/**
 * Server-side assembly of the affordability assessment (M21-05).
 *
 * Reads only the viewer's visible transactions of the last three complete owner
 * months in the assessed currency, and the workspace's loans. Writes nothing; no
 * figure enters logs, errors or audit metadata.
 */
export async function runLoanAffordability(input: {
  viewer: Viewer;
  terms: Pick<LoanTerms, "currency">;
  schedule: AmortisationSchedule;
  now?: Date;
}): Promise<AffordabilityResult> {
  const currency = input.terms.currency;
  const today = todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE, input.now);
  const currentMonthKey = toDateOnlyString(today).slice(0, 7);
  const window = affordabilityMonthWindow(currentMonthKey);

  const [transactions, allLoans] = await Promise.all([
    listAffordabilityTransactions(input.viewer, {
      currency,
      from: window.from,
      to: window.to,
    }),
    listLoans(input.viewer.workspaceId),
  ]);

  const months = buildAffordabilityMonths({
    keys: window.keys,
    currency,
    transactions,
  });

  const activeLoans = allLoans.filter((loan) => !loan.archived);
  const sameCurrencyLoans = activeLoans.filter((loan) => loan.currency === currency);
  const excludedOtherCurrencyLoans = activeLoans.length - sameCurrencyLoans.length;
  const existingLoans: LoanDebtServiceResult[] = sameCurrencyLoans.map((loan) =>
    loanDebtServiceForMonth(loan, currentMonthKey),
  );

  const firstInsurance = input.schedule.periods[0]?.insurance ?? new Decimal(0);
  const newInstalment = input.schedule.totals.monthlyPayment.plus(firstInsurance);

  return assessLoanAffordability({
    currency,
    months,
    existingLoans,
    newInstalment,
    excludedOtherCurrencyLoans,
  });
}
