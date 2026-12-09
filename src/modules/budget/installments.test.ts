import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  buildInstallments,
  INSTALLMENT_MAX_COUNT,
  INSTALLMENT_MIN_COUNT,
  installmentCapacity,
} from "./installments";
import { HORIZON_MAXIMUM_MONTHS } from "./simulation";

const NOW = new Date("2026-10-27T12:00:00.000Z");

function date(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function iso(value: { date: Date }): string {
  return value.date.toISOString().slice(0, 10);
}

describe("buildInstallments", () => {
  it("splits a total exactly, giving the extra cents to the earliest installments", () => {
    const installments = buildInstallments({
      total: new Decimal("1000"),
      count: 3,
      firstDate: date("2026-10-15"),
    });

    expect(installments.map((installment) => installment.amount.toFixed(2))).toEqual([
      "333.34",
      "333.33",
      "333.33",
    ]);
    expect(
      installments
        .reduce((sum, installment) => sum.plus(installment.amount), new Decimal(0))
        .toFixed(2),
    ).toBe("1000.00");
  });

  it("keeps cent-level totals exact without floating point drift", () => {
    const installments = buildInstallments({
      total: new Decimal("0.10"),
      count: 3,
      firstDate: date("2026-10-01"),
    });

    expect(installments.map((installment) => installment.amount.toFixed(2))).toEqual([
      "0.04",
      "0.03",
      "0.03",
    ]);
  });

  it("spreads one installment per month on the same day", () => {
    const installments = buildInstallments({
      total: new Decimal("480"),
      count: 4,
      firstDate: date("2026-11-15"),
    });

    expect(installments.map(iso)).toEqual([
      "2026-11-15",
      "2026-12-15",
      "2027-01-15",
      "2027-02-15",
    ]);
  });

  it("clamps a day that does not exist in the target month", () => {
    const installments = buildInstallments({
      total: new Decimal("100"),
      count: 3,
      firstDate: date("2026-01-31"),
    });

    expect(installments.map(iso)).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
    ]);

    const leapYear = buildInstallments({
      total: new Decimal("100"),
      count: 2,
      firstDate: date("2028-01-31"),
    });
    expect(leapYear.map(iso)).toEqual(["2028-01-31", "2028-02-29"]);
  });

  it("rejects a count outside the supported bounds", () => {
    for (const count of [INSTALLMENT_MIN_COUNT - 1, INSTALLMENT_MAX_COUNT + 1, 2.5]) {
      expect(() =>
        buildInstallments({
          total: new Decimal("100"),
          count,
          firstDate: date("2026-10-15"),
        }),
      ).toThrow(RangeError);
    }
  });

  it("rejects a non-positive total or one that cannot fund every installment", () => {
    for (const total of ["0", "-10", "0.02"]) {
      expect(() =>
        buildInstallments({
          total: new Decimal(total),
          count: 3,
          firstDate: date("2026-10-15"),
        }),
      ).toThrow(RangeError);
    }
  });
});

describe("installmentCapacity", () => {
  it("allows the full horizon from the current month", () => {
    expect(installmentCapacity(date("2026-10-01"), NOW)).toBe(INSTALLMENT_MAX_COUNT);
  });

  it("shortens the capacity when the first payment is in the future", () => {
    expect(installmentCapacity(date("2026-11-15"), NOW)).toBe(
      INSTALLMENT_MAX_COUNT - 1,
    );
    expect(installmentCapacity(date("2027-01-15"), NOW)).toBe(
      INSTALLMENT_MAX_COUNT - 3,
    );
  });

  it("keeps the full capacity for a plan backdated into the past", () => {
    expect(installmentCapacity(date("2026-07-15"), NOW)).toBe(INSTALLMENT_MAX_COUNT);
  });

  it("returns zero once the first payment is beyond the horizon", () => {
    expect(installmentCapacity(date("2028-12-15"), NOW)).toBe(0);
  });
});

describe("installment bounds", () => {
  it("shares the simulation horizon bound", () => {
    expect(INSTALLMENT_MAX_COUNT).toBe(HORIZON_MAXIMUM_MONTHS);
  });
});
