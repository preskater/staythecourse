import Decimal from "decimal.js";
import { toCsv, type CsvColumn } from "@/lib/csv";
import { toDateOnlyString } from "@/lib/dates";
import type { AmortisationSchedule } from "./amortisation";

/**
 * CSV of one amortisation schedule (M21-07).
 *
 * Shared by the export of a stored loan's schedule and the non-persistent simulation
 * export. The file holds one row per period (1-based `periode`) followed by a single
 * `TOTAL` row: sums of interest, principal, insurance and payments, plus the engine's
 * loan totals (fees, total cost, monthly payment, effective annual rate — empty when
 * unavailable). Amounts are exact two-decimal strings with a dot separator, dates
 * `YYYY-MM-DD`, the rate four decimals. The term cap (600 periods) is far below the
 * export row bound, so a schedule is never truncated.
 *
 * `feesKnown` must be `false` for a stored loan whose fees were never recorded: the
 * engine then runs with zero fees (period rows are unaffected), but the fees, total
 * cost and TAEG cells stay empty instead of presenting that assumption as a fact.
 */

type ScheduleRow = {
  period: string;
  dueDate: string;
  openingBalance: string;
  interest: string;
  principal: string;
  insurance: string;
  payment: string;
  closingBalance: string;
  fees: string;
  totalCost: string;
  monthlyPayment: string;
  effectiveRate: string;
};

const SCHEDULE_COLUMNS: CsvColumn<ScheduleRow>[] = [
  { key: "period", header: "periode" },
  { key: "dueDate", header: "date_echeance" },
  { key: "openingBalance", header: "solde_initial" },
  { key: "interest", header: "interets" },
  { key: "principal", header: "capital" },
  { key: "insurance", header: "assurance" },
  { key: "payment", header: "echeance" },
  { key: "closingBalance", header: "solde_final" },
  { key: "fees", header: "frais_dossier" },
  { key: "totalCost", header: "cout_total" },
  { key: "monthlyPayment", header: "mensualite" },
  { key: "effectiveRate", header: "taeg" },
];

export function buildLoanScheduleCsv(
  schedule: AmortisationSchedule,
  options: { feesKnown: boolean },
): {
  csv: string;
  rowCount: number;
} {
  const { feesKnown } = options;
  const totalPrincipal = schedule.periods.reduce(
    (total, period) => total.plus(period.principal),
    new Decimal(0),
  );
  const totalPayments = schedule.periods.reduce(
    (total, period) => total.plus(period.totalPayment),
    new Decimal(0),
  );

  const rows: ScheduleRow[] = schedule.periods.map((period) => ({
    period: String(period.index + 1),
    dueDate: toDateOnlyString(period.dueDate),
    openingBalance: period.openingBalance.toFixed(2),
    interest: period.interest.toFixed(2),
    principal: period.principal.toFixed(2),
    insurance: period.insurance.toFixed(2),
    payment: period.totalPayment.toFixed(2),
    closingBalance: period.closingBalance.toFixed(2),
    fees: "",
    totalCost: "",
    monthlyPayment: "",
    effectiveRate: "",
  }));

  rows.push({
    period: "TOTAL",
    dueDate: "",
    openingBalance: "",
    interest: schedule.totals.totalInterest.toFixed(2),
    principal: totalPrincipal.toFixed(2),
    insurance: schedule.totals.totalInsurance.toFixed(2),
    payment: totalPayments.toFixed(2),
    closingBalance: "",
    fees: feesKnown ? schedule.totals.totalFees.toFixed(2) : "",
    totalCost: feesKnown ? schedule.totals.totalCost.toFixed(2) : "",
    monthlyPayment: schedule.totals.monthlyPayment.toFixed(2),
    effectiveRate:
      feesKnown && schedule.totals.effectiveAnnualRate !== null
        ? schedule.totals.effectiveAnnualRate.toFixed(4)
        : "",
  });

  return { csv: toCsv(rows, SCHEDULE_COLUMNS), rowCount: schedule.periods.length };
}
