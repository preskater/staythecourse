import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseDateOnly } from "@/lib/dates";
import {
  addMonthsClamped,
  buildQuoteDocumentData,
  computeLineCents,
  computeQuoteTotals,
  counterAdvanceFor,
  formatQuoteDate,
  formatQuoteNumber,
  nextQuoteNumber,
  nextQuoteSequence,
  numberPatternError,
  parseQuoteNumber,
  quoteInputSchema,
  VAT_ZERO_MENTION,
} from "./quotes";

const numbering = {
  prefix: "D",
  pattern: "{PREFIX}-{YYYY}-{SEQ:4}",
  counter: 920,
  counterYear: 2026,
  resetYearly: true,
};

/** Intl inserts narrow no-break spaces; tests compare on plain spaces. */
function plain(value: string): string {
  return value.replace(/[  ]/g, " ");
}

describe("quote numbering", () => {
  it("renders the documented default", () => {
    expect(
      formatQuoteNumber("{PREFIX}-{YYYY}-{SEQ:4}", {
        prefix: "D",
        year: 2026,
        month: 9,
        sequence: 1,
      }),
    ).toBe("D-2026-0001");
  });

  it("renders month and zero padding tokens", () => {
    expect(
      formatQuoteNumber("{PREFIX}/{MM}/{YYYY}-{SEQ:3}", {
        prefix: "DEV",
        year: 2026,
        month: 2,
        sequence: 7,
      }),
    ).toBe("DEV/02/2026-007");
  });

  it("increments, resets yearly, and keeps counting when the reset is off", () => {
    expect(nextQuoteSequence(numbering, 2026)).toBe(921);
    expect(nextQuoteSequence(numbering, 2027)).toBe(1);
    expect(nextQuoteSequence({ ...numbering, resetYearly: false }, 2027)).toBe(921);
  });

  it("previews the next number", () => {
    expect(nextQuoteNumber(numbering, 2026, 9)).toBe("D-2026-0921");
  });

  it("reads a number back through the pattern", () => {
    expect(parseQuoteNumber(numbering, "D-2026-0921")).toEqual({
      sequence: 921,
      year: 2026,
      month: null,
    });
    expect(parseQuoteNumber(numbering, "D-2026-12345")?.sequence).toBe(12345);
    expect(parseQuoteNumber(numbering, "libre-2026-0921")).toBeNull();

    const monthFirst = {
      ...numbering,
      pattern: "{SEQ:3}/{MM}/{YYYY}",
    };
    expect(parseQuoteNumber(monthFirst, "007/09/2026")).toEqual({
      sequence: 7,
      year: 2026,
      month: 9,
    });
  });

  it("offers to advance the counter only for a higher sequence in the same year", () => {
    expect(counterAdvanceFor(numbering, "D-2026-0921", 2026)).toBe(921);
    expect(counterAdvanceFor(numbering, "D-2026-0920", 2026)).toBeNull();
    expect(counterAdvanceFor(numbering, "D-2025-9999", 2026)).toBeNull();
    expect(counterAdvanceFor(numbering, "D-2027-0001", 2027)).toBe(1);
  });

  it("refuses an unusable pattern", () => {
    expect(numberPatternError("{PREFIX}-{YYYY}-{SEQ:4}")).toBeNull();
    expect(numberPatternError("{PREFIX}-{YYYY}")).toMatch(/SEQ/);
    expect(numberPatternError("{PREFIX}-{SEQ:4}-{SEQ:2}")).toMatch(/seul/);
    expect(numberPatternError("{PREFIX}-{ANNEE}-{SEQ:4}")).toMatch(/jeton/);
    expect(numberPatternError("{PREFIX}-{SEQ:0}")).toMatch(/1 et 6/);
  });
});

describe("one month later, clamped", () => {
  it.each([
    ["2026-01-31", "2026-02-28"],
    ["2028-01-31", "2028-02-29"],
    ["2026-03-31", "2026-04-30"],
    ["2026-05-31", "2026-06-30"],
    ["2026-12-31", "2027-01-31"],
    ["2026-01-15", "2026-02-15"],
  ])("%s → %s", (issue, expected) => {
    expect(addMonthsClamped(parseDateOnly(issue)).toISOString().slice(0, 10)).toBe(
      expected,
    );
  });

  it("prints the reference date format", () => {
    expect(plain(formatQuoteDate(parseDateOnly("2026-09-15")))).toContain("2026");
    expect(plain(formatQuoteDate(parseDateOnly("2026-09-15")))).toContain("sept");
  });
});

function line(overrides: Partial<Parameters<typeof computeLineCents>[0]> = {}) {
  return {
    quantity: 1,
    unitPriceHT: 100,
    vatRate: 20,
    discountKind: "NONE" as const,
    discountValue: 0,
    ...overrides,
  };
}

describe("line and quote totals", () => {
  it("computes the reference zero-rated line exactly", () => {
    expect(
      computeLineCents({
        quantity: 1,
        unitPriceHT: new Decimal(1500),
        vatRate: 0,
        discountKind: "NONE",
        discountValue: 0,
      }),
    ).toEqual({ totalHTCents: 150_000, vatCents: 0, totalTTCCents: 150_000 });
  });

  it("applies a decimal quantity once, without float drift", () => {
    expect(
      computeLineCents(line({ quantity: 1.5, unitPriceHT: 0.1, vatRate: 0 })),
    ).toEqual({ totalHTCents: 15, vatCents: 0, totalTTCCents: 15 });
  });

  it("rounds VAT once per line", () => {
    expect(computeLineCents(line({ unitPriceHT: 9.99, vatRate: 20 }))).toEqual({
      totalHTCents: 999,
      vatCents: 200,
      totalTTCCents: 1199,
    });
  });

  it("handles percent and amount discounts", () => {
    expect(
      computeLineCents(line({ discountKind: "PERCENT", discountValue: 10 })),
    ).toEqual({ totalHTCents: 9_000, vatCents: 1_800, totalTTCCents: 10_800 });
    expect(
      computeLineCents(
        line({ quantity: 2, discountKind: "AMOUNT", discountValue: 25, vatRate: 0 }),
      ),
    ).toEqual({ totalHTCents: 17_500, vatCents: 0, totalTTCCents: 17_500 });
  });

  it("never lets a discount produce a negative base", () => {
    expect(
      computeLineCents(
        line({ unitPriceHT: 10, discountKind: "AMOUNT", discountValue: 50, vatRate: 0 }),
      ).totalHTCents,
    ).toBe(0);
  });

  it("groups the VAT detail by rate and totals the quote", () => {
    const totals = computeQuoteTotals([
      line({ unitPriceHT: 100, vatRate: 20 }),
      line({ unitPriceHT: 50, vatRate: 10 }),
      line({ unitPriceHT: 30, vatRate: 0 }),
    ]);

    expect(totals.totalHTCents).toBe(18_000);
    expect(totals.totalVATCents).toBe(2_500);
    expect(totals.totalTTCCents).toBe(20_500);
    expect(totals.vatGroups.map((group) => group.rate.toNumber())).toEqual([0, 10, 20]);
    expect(totals.vatGroups[2]).toMatchObject({ baseHTCents: 10_000, vatCents: 2_000 });
  });

  it("answers zeros for a quote without lines", () => {
    expect(computeQuoteTotals([])).toEqual({
      totalHTCents: 0,
      totalVATCents: 0,
      totalTTCCents: 0,
      vatGroups: [],
    });
  });
});

function quoteInput() {
  return {
    number: "",
    clientId: "client-1",
    issueDate: "2026-09-15",
    expiryDate: "2026-10-15",
    saleType: "SERVICE_PROVISION",
    status: "BROUILLON",
    specialMention: "",
    latePenalties: "",
    recoveryFee: "40,00",
    discountText: "",
    paymentMethod: "BANK_TRANSFER",
    paymentAccountId: "",
    lines: [
      {
        name: "Site vitrine",
        description: "Conception graphique\nResponsive design",
        quantity: "1",
        unit: "UNIT",
        customUnit: "",
        unitPriceHT: "1 500,00",
        vatRate: "0",
        discountKind: "NONE",
        discountValue: "0",
      },
    ],
  };
}

describe("quote validation", () => {
  it("parses a valid quote into dates, decimals and bullets", () => {
    const parsed = quoteInputSchema.safeParse(quoteInput());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.issueDate.toISOString().slice(0, 10)).toBe("2026-09-15");
    expect(parsed.data.recoveryFee.toNumber()).toBe(40);
    expect(parsed.data.lines[0].quantity.toNumber()).toBe(1);
    expect(parsed.data.lines[0].description).toEqual([
      "Conception graphique",
      "Responsive design",
    ]);
  });

  it("refuses an expiry before the issue date", () => {
    const parsed = quoteInputSchema.safeParse({
      ...quoteInput(),
      expiryDate: "2026-09-14",
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0].path).toEqual(["expiryDate"]);
    }
  });

  it("refuses a custom unit without its label", () => {
    const parsed = quoteInputSchema.safeParse({
      ...quoteInput(),
      lines: [{ ...quoteInput().lines[0], unit: "CUSTOM" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("refuses a discount larger than the line", () => {
    const parsed = quoteInputSchema.safeParse({
      ...quoteInput(),
      lines: [
        {
          ...quoteInput().lines[0],
          discountKind: "AMOUNT",
          discountValue: "2 000,00",
        },
      ],
    });
    expect(parsed.success).toBe(false);
  });

  it("refuses a quote without lines", () => {
    expect(quoteInputSchema.safeParse({ ...quoteInput(), lines: [] }).success).toBe(
      false,
    );
  });
});

describe("the print view model", () => {
  const seller = {
    name: "Société Fictive",
    legalForm: "SAS, société par actions simplifiée",
    shareCapital: "120.00",
    siren: "000 000 000",
    vatNumber: "FR00000000000",
    email: "contact@example.test",
    phone: null,
    addressLine1: "1 rue de l'Exemple",
    addressLine2: null,
    postalCode: "75000",
    city: "Paris",
    country: "France",
    logoDataUrl: null,
    bankName: "Banque fictive",
    iban: "FR0000000000000000000000000",
    bic: "DEMOFR22",
  };
  const client = {
    name: "Client fictif",
    contactName: null,
    legalId: "000000000",
    addressLine1: "9 avenue des Tests",
    addressLine2: null,
    postalCode: "75000",
    city: "Paris",
    country: "France",
    email: "client@example.test",
    vatNumber: null,
  };

  const data = buildQuoteDocumentData({
    number: "D-2026-0921",
    issueDate: parseDateOnly("2026-09-15"),
    expiryDate: parseDateOnly("2026-10-15"),
    saleType: "SERVICE_PROVISION",
    status: "BROUILLON",
    seller,
    client,
    specialMention: VAT_ZERO_MENTION,
    latePenalties: "trois fois le taux légal.",
    recoveryFee: new Decimal(40),
    discountText: "Pas d'escompte",
    paymentMethod: "BANK_TRANSFER",
    paymentAccount: null,
    lines: [
      {
        name: "Développement de site vitrine",
        description: Array.from({ length: 24 }, (_, index) => `Prestation ${index + 1}`),
        quantity: new Decimal(1),
        unit: "UNIT",
        customUnit: null,
        unitPriceHT: new Decimal(1500),
        vatRate: new Decimal(0),
        discountKind: "NONE",
        discountValue: new Decimal(0),
      },
    ],
    currency: "EUR",
  });

  it("keeps all 24 bullets and the zero-rated totals", () => {
    expect(data.lines[0].bullets).toHaveLength(24);
    expect(plain(data.totals.totalTTCLabel)).toBe("1 500,00 €");
    expect(plain(data.totals.totalVATLabel)).toBe("0,00 €");
    expect(data.vatGroups).toHaveLength(1);
    expect(data.vatGroups[0].rateLabel).toBe("Aucune");
  });

  it("builds the legal footer and the labels", () => {
    expect(plain(data.legalLine)).toContain("Société Fictive");
    expect(plain(data.legalLine)).toContain("N° SIREN 000 000 000");
    expect(data.saleTypeLabel).toBe("Prestations de services");
    expect(plain(data.recoveryFeeLabel)).toBe("40,00 €");
  });
});
