import Decimal from "decimal.js";
import { currentMonthKey, parseMonthKey, toDateOnlyString } from "@/lib/dates";

/**
 * Splits one simulated expense into evenly spread monthly installments.
 *
 * A simulated expense is already a list of dated payments, so "pay in 3 or 4 times"
 * only needs a generator over that list. The rules are fixed so two identical inputs
 * always produce the same plan:
 *
 * - The total is split in cents: the installments always add up to exactly the amount
 *   typed. Extra cents go to the earliest installments (1 000,00 in 3 gives
 *   333,34 / 333,33 / 333,33), never to a rounded-away remainder.
 * - Every installment keeps the first payment's day of the month, clamped to the end
 *   of its month: a first payment on the 31st falls on 28/29 February, then returns
 *   to the 31st in March.
 * - The count is bounded by the simulation horizon: a plan is never projected beyond
 *   `HORIZON_MAXIMUM_MONTHS` months, and `installmentCapacity` tells the caller how
 *   many monthly installments still fit from a given first date.
 */

export const INSTALLMENT_MIN_COUNT = 2;
/**
 * Same bound as `HORIZON_MAXIMUM_MONTHS` (guarded by a test).
 *
 * Kept as a literal rather than imported from the simulation engine: the generator
 * runs in the browser and the engine has no business being shipped there.
 */
export const INSTALLMENT_MAX_COUNT = 24;

export type Installment = {
  /** Exact amount with at most two decimals. */
  amount: Decimal;
  /** Calendar day at UTC midnight, like every operation date. */
  date: Date;
};

function toCents(value: Decimal): number {
  return value.times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * How many monthly installments fit the simulation horizon when the first one is
 * dated `firstDate`.
 *
 * The horizon starts at the current month (or earlier, when a payment is dated in
 * the past) and spans 24 months. A future first payment therefore leaves fewer
 * months for the schedule than one dated today.
 */
export function installmentCapacity(firstDate: Date, now: Date = new Date()): number {
  if (Number.isNaN(firstDate.getTime())) {
    throw new RangeError("Invalid first installment date.");
  }

  const current = parseMonthKey(currentMonthKey(now));
  const first = parseMonthKey(toDateOnlyString(firstDate).slice(0, 7));
  const offset = (first.year - current.year) * 12 + (first.month - current.month);

  return Math.max(0, INSTALLMENT_MAX_COUNT - Math.max(0, offset));
}

/**
 * Builds the monthly schedule for one total.
 *
 * Throws a `RangeError` on a count outside the supported bounds, a non-positive
 * total, or a total too small to give at least one cent to every installment: those
 * are invalid plans, not amounts to round into shape.
 */
export function buildInstallments(input: {
  total: Decimal;
  count: number;
  firstDate: Date;
}): Installment[] {
  const { total, count, firstDate } = input;

  if (
    !Number.isInteger(count) ||
    count < INSTALLMENT_MIN_COUNT ||
    count > INSTALLMENT_MAX_COUNT
  ) {
    throw new RangeError(`Invalid installment count: ${count}`);
  }
  if (!total.isFinite() || !total.greaterThan(0)) {
    throw new RangeError(`Invalid installment total: ${total.toString()}`);
  }
  if (Number.isNaN(firstDate.getTime())) {
    throw new RangeError("Invalid first installment date.");
  }

  const totalCents = toCents(total);
  if (totalCents < count) {
    throw new RangeError(
      "Installment total is smaller than one cent per installment.",
    );
  }

  const baseCents = Math.floor(totalCents / count);
  const extraCents = totalCents - baseCents * count;
  const startDay = firstDate.getUTCDate();
  const startMonthIndex = firstDate.getUTCFullYear() * 12 + firstDate.getUTCMonth();

  return Array.from({ length: count }, (_, index) => {
    const monthIndex = startMonthIndex + index;
    const year = Math.floor(monthIndex / 12);
    const month = (monthIndex % 12) + 1;
    const day = Math.min(startDay, lastDayOfMonth(year, month));
    const cents = baseCents + (index < extraCents ? 1 : 0);

    return {
      amount: new Decimal(cents).dividedBy(100).toDecimalPlaces(2),
      date: new Date(Date.UTC(year, month - 1, day)),
    };
  });
}
