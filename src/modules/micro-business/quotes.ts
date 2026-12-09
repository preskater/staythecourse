import Decimal from "decimal.js";
import { z } from "zod";
import { parseDateOnly, toDateOnlyString } from "@/lib/dates";
import { formatMoney, type Currency } from "@/lib/money";
import { amount, optionalId, optionalText, requiredDate } from "@/lib/validation";
import type { ClientSummary } from "./domain";

/**
 * French quotes ("devis"): editor contract, numbering, totals and the print view model.
 *
 * Amounts are stored with two decimals but every total is computed in integer cents and
 * rounded once per line: gross, discount and VAT each leave at most one half-up
 * rounding, so a printed quote never drifts from the sum of its lines.
 *
 * Numbering is a pattern with four tokens (`{PREFIX}`, `{YYYY}`, `{MM}`, `{SEQ:n}`).
 * The counter is allocated in a database transaction (see the repository); the functions
 * here only describe the next number and match a manually typed one.
 *
 * This module is imported by client components: it must stay free of Prisma and of any
 * server-only import. Dates and `Decimal`s cross the client boundary as strings only.
 */

export const QUOTE_SALE_TYPES = ["GOODS_DELIVERY", "SERVICE_PROVISION"] as const;
export type QuoteSaleType = (typeof QUOTE_SALE_TYPES)[number];

export const QUOTE_SALE_TYPE_LABELS: Record<QuoteSaleType, string> = {
  GOODS_DELIVERY: "Livraisons de biens",
  SERVICE_PROVISION: "Prestations de services",
};

export const QUOTE_STATUSES = [
  "BROUILLON",
  "ENVOYE",
  "ACCEPTE",
  "REFUSE",
  "EXPIRE",
] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export const QUOTE_STATUS_LABELS: Record<QuoteStatus, string> = {
  BROUILLON: "Brouillon",
  ENVOYE: "Envoyé",
  ACCEPTE: "Accepté",
  REFUSE: "Refusé",
  EXPIRE: "Expiré",
};

export const QUOTE_UNITS = [
  "UNIT",
  "KG",
  "G",
  "HOUR",
  "DAY",
  "MONTH",
  "FLAT_RATE",
  "METER",
  "SQUARE_METER",
  "LITER",
  "CUSTOM",
] as const;
export type QuoteUnit = (typeof QUOTE_UNITS)[number];

export const QUOTE_UNIT_LABELS: Record<QuoteUnit, string> = {
  UNIT: "unité",
  KG: "kg",
  G: "g",
  HOUR: "heure",
  DAY: "jour",
  MONTH: "mois",
  FLAT_RATE: "forfait",
  METER: "m",
  SQUARE_METER: "m²",
  LITER: "l",
  CUSTOM: "personnalisée",
};

export const QUOTE_DISCOUNT_KINDS = ["NONE", "PERCENT", "AMOUNT"] as const;
export type QuoteDiscountKind = (typeof QUOTE_DISCOUNT_KINDS)[number];

export const QUOTE_DISCOUNT_LABELS: Record<QuoteDiscountKind, string> = {
  NONE: "Aucune",
  PERCENT: "Pourcentage",
  AMOUNT: "Montant",
};

/** How a quote is paid; the label is printed in the payment block. */
export const QUOTE_PAYMENT_METHODS = [
  "BANK_TRANSFER",
  "CARD",
  "CHEQUE",
  "CASH",
  "DIRECT_DEBIT",
  "OTHER",
] as const;
export type QuotePaymentMethod = (typeof QUOTE_PAYMENT_METHODS)[number];

export const QUOTE_PAYMENT_METHOD_LABELS: Record<QuotePaymentMethod, string> = {
  BANK_TRANSFER: "Virement bancaire",
  CARD: "Carte bancaire",
  CHEQUE: "Chèque",
  CASH: "Espèces",
  DIRECT_DEBIT: "Prélèvement",
  OTHER: "Autre",
};

/**
 * A neutral mark shown when the seller has not uploaded a logo, so the document never
 * opens with an empty grey box. Code-owned: it is not validated like an uploaded image.
 */
export const DEFAULT_LOGO_DATA_URL =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNTYgMjU2Ij48cmVjdCB3aWR0aD0iMjU2IiBoZWlnaHQ9IjI1NiIgcng9IjM2IiBmaWxsPSIjZWNlY2VjIi8+PHBhdGggZD0iTTg0IDYwaDU2YzM0IDAgNTYgMjIgNTYgNTR2MjhjMCAzMi0yMiA1NC01NiA1NEg4NHoiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzFhMWExYSIgc3Ryb2tlLXdpZHRoPSIxOCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjxwYXRoIGQ9Ik0xMTYgOTZoMjJjMTYgMCAyNiAxMSAyNiAyNnYxMmMwIDE1LTEwIDI2LTI2IDI2aC0yMnoiIGZpbGw9IiMxYTFhMWEiLz48L3N2Zz4=";

/** The VAT rates offered by the editor, in the reference document's order. */
export const QUOTE_VAT_RATES = ["0", "2.1", "5.5", "8.5", "10", "20"] as const;

export const VAT_ZERO_MENTION = "TVA non applicable, art. L. 223-3 du CIBS";

/** Legal mentions offered next to the free-text field for a zero-rated quote. */
export const VAT_MENTION_PRESETS = [
  VAT_ZERO_MENTION,
  "TVA non applicable, art. 293 B du CGI",
  "Autoliquidation",
  "Exonération de TVA, art. 262 ter I du CGI",
] as const;

export const DEFAULT_LATE_PENALTIES =
  "trois fois le taux annuel d'intérêt légal en vigueur calculé depuis la date d'échéance jusqu'à complet paiement du prix.";
export const DEFAULT_DISCOUNT_TEXT = "Pas d'escompte";
export const DEFAULT_RECOVERY_FEE = "40";

/** Formatting --------------------------------------------------------------------- */

const EURO = "EUR" as const;

export function formatCents(cents: number, currency: Currency = EURO): string {
  return formatMoney({ amount: new Decimal(cents).div(100), currency });
}

export function formatAmount(value: Decimal, currency: Currency = EURO): string {
  return formatMoney({ amount: value, currency });
}

/** `15 sept. 2026`, the reference document's date format (not the app's `15/09/2026`). */
export function formatQuoteDate(value: Date): string {
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(value);
}

/** A quantity for display: at most three decimals, French separator. */
export function formatQuantity(value: Decimal): string {
  return new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 3 }).format(
    value.toNumber(),
  );
}

export function unitLabel(unit: QuoteUnit, customUnit: string | null): string {
  return unit === "CUSTOM" ? (customUnit ?? "") : QUOTE_UNIT_LABELS[unit];
}

export function vatRateLabel(rate: Decimal): string {
  return rate.isZero()
    ? "Aucune"
    : `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(rate.toNumber())} %`;
}

/**
 * The issue date plus one month, clamped to the target month's length.
 *
 * Calendar arithmetic, not 30 days: 31 January → 28/29 February, 31 March → 30 April,
 * 31 December → 31 January. The date is a UTC calendar day, as everywhere in the app.
 */
export function addMonthsClamped(value: Date, months = 1): Date {
  const year = value.getUTCFullYear();
  const month = value.getUTCMonth();
  const day = value.getUTCDate();
  const target = new Date(Date.UTC(year, month + months, 1));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));

  return target;
}

/** Numbering ---------------------------------------------------------------------- */

export type QuoteNumbering = {
  prefix: string;
  pattern: string;
  counter: number;
  counterYear: number | null;
  resetYearly: boolean;
};

export type NumberTokens = {
  prefix: string;
  year: number;
  month: number;
  sequence: number;
};

/** The French refusal for an unusable pattern, or `null` when it is valid. */
export function numberPatternError(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    return "Le modèle de numérotation est requis.";
  }
  if (trimmed.length > 80) {
    return "Le modèle de numérotation est limité à 80 caractères.";
  }

  const remainder = trimmed.replace(/\{(PREFIX|YYYY|MM|SEQ:(\d))\}/g, "");
  if (remainder.includes("{") || remainder.includes("}")) {
    return "Le modèle contient un jeton inconnu. Jetons acceptés : {PREFIX}, {YYYY}, {MM}, {SEQ:n}.";
  }

  const sequences = [...trimmed.matchAll(/\{SEQ:(\d)\}/g)];
  if (sequences.length === 0) {
    return "Le modèle doit contenir le jeton {SEQ:n}, par exemple {SEQ:4}.";
  }
  if (sequences.length > 1) {
    return "Le modèle ne peut contenir qu'un seul jeton {SEQ:n}.";
  }
  if (Number(sequences[0][1]) < 1 || Number(sequences[0][1]) > 6) {
    return "Le numéro de séquence accepte entre 1 et 6 chiffres.";
  }

  return null;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** Renders one number from a pattern. The pattern must have been validated first. */
export function formatQuoteNumber(pattern: string, tokens: NumberTokens): string {
  return pattern.replace(/\{(PREFIX|YYYY|MM|SEQ:(\d))\}/g, (_match, token: string, width: string) => {
    switch (token) {
      case "PREFIX":
        return tokens.prefix;
      case "YYYY":
        return pad(tokens.year, 4);
      case "MM":
        return pad(tokens.month, 2);
      default:
        return pad(tokens.sequence, Number(width));
    }
  });
}

/** The sequence the next auto number will use, honouring the yearly reset. */
export function nextQuoteSequence(
  numbering: QuoteNumbering,
  year: number,
): number {
  if (numbering.resetYearly && numbering.counterYear !== year) {
    return 1;
  }

  return numbering.counter + 1;
}

export function nextQuoteNumber(
  numbering: QuoteNumbering,
  year: number,
  month: number,
): string {
  return formatQuoteNumber(numbering.pattern, {
    prefix: numbering.prefix,
    year,
    month,
    sequence: nextQuoteSequence(numbering, year),
  });
}

export type ParsedQuoteNumber = {
  sequence: number;
  year: number | null;
  month: number | null;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Reads a manually typed number back through the pattern, so the editor can tell
 * whether it carries a sequence ahead of the counter. A number that does not match the
 * pattern is simply custom: `null`, never an error.
 */
export function parseQuoteNumber(
  numbering: QuoteNumbering,
  number: string,
): ParsedQuoteNumber | null {
  if (numberPatternError(numbering.pattern) !== null) {
    return null;
  }

  const order: ("year" | "month" | "sequence")[] = [];

  const source = quoteNumberRegexSource(numbering.pattern, (token, width) => {
    switch (token) {
      case "PREFIX":
        return escapeRegExp(numbering.prefix);
      case "YYYY":
        order.push("year");
        return "(\\d{4})";
      case "MM":
        order.push("month");
        return "(\\d{2})";
      default:
        order.push("sequence");
        return `(\\d{${Number(width)},})`;
    }
  });

  const match = new RegExp(`^${source}$`).exec(number);
  if (!match) {
    return null;
  }

  const values = match.slice(1).map(Number);
  const parsed: ParsedQuoteNumber = { sequence: 0, year: null, month: null };
  order.forEach((kind, index) => {
    if (kind === "year") {
      parsed.year = values[index];
    } else if (kind === "month") {
      parsed.month = values[index];
    } else {
      parsed.sequence = values[index];
    }
  });

  return parsed;
}

/** Rebuilds a pattern as a regex source, letting the caller wrap each token. */
function quoteNumberRegexSource(
  pattern: string,
  token: (name: string, width: string) => string,
): string {
  let source = "";
  let lastIndex = 0;
  for (const match of pattern.matchAll(/\{(PREFIX|YYYY|MM|SEQ:(\d))\}/g)) {
    source += escapeRegExp(pattern.slice(lastIndex, match.index));
    const name = match[1].startsWith("SEQ:") ? "SEQ" : match[1];
    source += token(name, match[2] ?? "");
    lastIndex = (match.index ?? 0) + match[0].length;
  }
  source += escapeRegExp(pattern.slice(lastIndex));

  return source;
}

/**
 * The sequence to store when a manual number is ahead of the counter, or `null` when
 * the counter already covers it. The quote action offers this move to the owner.
 */
export function counterAdvanceFor(
  numbering: QuoteNumbering,
  number: string,
  year: number,
): number | null {
  const parsed = parseQuoteNumber(numbering, number);
  if (!parsed) {
    return null;
  }
  if (parsed.year !== null && parsed.year !== year) {
    return null;
  }

  const current =
    numbering.resetYearly && numbering.counterYear !== year ? 0 : numbering.counter;

  return parsed.sequence > current ? parsed.sequence : null;
}

/** Totals ------------------------------------------------------------------------- */

export type QuoteLineMoney = {
  quantity: Decimal.Value;
  unitPriceHT: Decimal.Value;
  vatRate: Decimal.Value;
  discountKind: QuoteDiscountKind;
  discountValue: Decimal.Value;
};

export type LineCents = {
  totalHTCents: number;
  vatCents: number;
  totalTTCCents: number;
};

function toCents(value: Decimal): number {
  return value.toNumber();
}

function grossCentsOf(line: QuoteLineMoney): Decimal {
  return new Decimal(line.quantity)
    .mul(new Decimal(line.unitPriceHT))
    .mul(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

function discountCentsOf(line: QuoteLineMoney, grossCents: Decimal): Decimal {
  if (line.discountKind === "PERCENT") {
    return grossCents
      .mul(new Decimal(line.discountValue))
      .div(100)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  }
  if (line.discountKind === "AMOUNT") {
    return new Decimal(line.discountValue)
      .mul(100)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  }

  return new Decimal(0);
}

/**
 * One line's exact cents: the gross is rounded once, the discount once, the VAT once.
 * The discount is clamped to the gross: the editor refuses a larger one first, and a
 * stored row can never produce a negative base.
 */
export function computeLineCents(line: QuoteLineMoney): LineCents {
  const gross = grossCentsOf(line);
  const discount = Decimal.min(
    Decimal.max(discountCentsOf(line, gross), 0),
    gross,
  );
  const totalHT = gross.minus(discount);
  const vat = totalHT
    .mul(new Decimal(line.vatRate))
    .div(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

  return {
    totalHTCents: toCents(totalHT),
    vatCents: toCents(vat),
    totalTTCCents: toCents(totalHT.plus(vat)),
  };
}

export type VatGroup = {
  rate: Decimal;
  baseHTCents: number;
  vatCents: number;
};

export type QuoteTotals = {
  totalHTCents: number;
  totalVATCents: number;
  totalTTCCents: number;
  vatGroups: VatGroup[];
};

/** Totals of a quote, with the VAT detail grouped by rate and sorted ascending. */
export function computeQuoteTotals(lines: readonly QuoteLineMoney[]): QuoteTotals {
  const groups = new Map<string, VatGroup>();
  let totalHTCents = 0;
  let totalVATCents = 0;

  for (const line of lines) {
    const cents = computeLineCents(line);
    const rate = new Decimal(line.vatRate);
    const key = rate.toString();
    const group = groups.get(key) ?? { rate, baseHTCents: 0, vatCents: 0 };
    group.baseHTCents += cents.totalHTCents;
    group.vatCents += cents.vatCents;
    groups.set(key, group);
    totalHTCents += cents.totalHTCents;
    totalVATCents += cents.vatCents;
  }

  return {
    totalHTCents,
    totalVATCents,
    totalTTCCents: totalHTCents + totalVATCents,
    vatGroups: [...groups.values()].sort((left, right) =>
      left.rate.comparedTo(right.rate),
    ),
  };
}

/** Input validation --------------------------------------------------------------- */

const QUANTITY_MESSAGE = "Quantité invalide : un nombre positif avec au plus 3 décimales.";
const PRICE_MESSAGE = "Prix invalide. Exemples acceptés : 12,50, 1 234,56.";

function parseDecimalInput(raw: string, decimals: number): Decimal {
  const cleaned = raw
    .replace(/[\s  ]/g, "")
    .replace(/[€$£]/g, "");
  const pattern = new RegExp(`^[+]?\\d+(\\.\\d{1,${decimals}})?$`);
  if (!pattern.test(cleaned)) {
    throw new Error("invalid decimal");
  }

  return new Decimal(cleaned.startsWith("+") ? cleaned.slice(1) : cleaned);
}

const quantityField = z
  .string()
  .trim()
  .transform((value, ctx) => {
    try {
      return parseDecimalInput(value.replace(",", "."), 3);
    } catch {
      ctx.addIssue({ code: "custom", message: QUANTITY_MESSAGE });
      return z.NEVER;
    }
  })
  .refine((value) => value.gt(0), "La quantité doit être supérieure à zéro.");

const unitPriceField = z
  .string()
  .trim()
  .transform((value, ctx) => {
    try {
      return parseDecimalInput(value.replace(",", "."), 2);
    } catch {
      ctx.addIssue({ code: "custom", message: PRICE_MESSAGE });
      return z.NEVER;
    }
  })
  .refine((value) => value.gte(0), "Le prix unitaire doit être positif ou nul.");

export const quoteLineInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Le nom du produit est requis.")
      .max(200, "Le nom du produit est limité à 200 caractères."),
    description: z
      .string()
      .max(4000, "La description est limitée à 4000 caractères.")
      .default(""),
    quantity: quantityField,
    unit: z.enum(QUOTE_UNITS, "Unité inconnue."),
    customUnit: z
      .string()
      .trim()
      .max(40, "L'unité personnalisée est limitée à 40 caractères.")
      .default(""),
    unitPriceHT: unitPriceField,
    vatRate: z.enum(QUOTE_VAT_RATES, "Taux de TVA inconnu."),
    discountKind: z.enum(QUOTE_DISCOUNT_KINDS, "Remise inconnue.").default("NONE"),
    discountValue: z
      .string()
      .trim()
      .max(40, "La remise est limitée à 40 caractères.")
      .default("0"),
  })
  .superRefine((line, ctx) => {
    if (line.unit === "CUSTOM" && line.customUnit.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["customUnit"],
        message: "Nommez l'unité personnalisée.",
      });
    }

    if (line.discountKind === "NONE") {
      return;
    }

    if (line.discountKind === "PERCENT") {
      let percent: Decimal;
      try {
        percent = parseDecimalInput(line.discountValue.replace(",", "."), 2);
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["discountValue"],
          message: "Pourcentage de remise invalide.",
        });
        return;
      }
      if (percent.gt(100)) {
        ctx.addIssue({
          code: "custom",
          path: ["discountValue"],
          message: "La remise ne peut pas dépasser 100 %.",
        });
      }
      return;
    }

    let discount: Decimal;
    try {
      discount = parseDecimalInput(line.discountValue.replace(",", "."), 2);
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["discountValue"],
        message: "Montant de remise invalide.",
      });
      return;
    }
    const gross = grossCentsOf({
      quantity: line.quantity,
      unitPriceHT: line.unitPriceHT,
      vatRate: 0,
      discountKind: "NONE",
      discountValue: 0,
    });
    if (discount.mul(100).gt(gross)) {
      ctx.addIssue({
        code: "custom",
        path: ["discountValue"],
        message: "La remise ne peut pas dépasser le montant de la ligne.",
      });
    }
  })
  .transform((line) => {
    const discountValue =
      line.discountKind === "NONE"
        ? new Decimal(0)
        : parseDecimalInput(line.discountValue.replace(",", "."), 2);

    return {
      name: line.name,
      description: line.description
        .split("\n")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
      quantity: line.quantity,
      unit: line.unit,
      customUnit: line.unit === "CUSTOM" ? line.customUnit : null,
      unitPriceHT: line.unitPriceHT,
      vatRate: Number(line.vatRate),
      discountKind: line.discountKind,
      discountValue,
    };
  });

export type QuoteLineFormValues = z.input<typeof quoteLineInputSchema>;
export type ValidatedQuoteLine = z.output<typeof quoteLineInputSchema>;

export const quoteInputSchema = z
  .object({
    number: optionalText(40, "Le numéro est limité à 40 caractères.").refine(
      (value) => value === null || !/[\n\r\t]/.test(value),
      { message: "Le numéro ne peut pas contenir de retour à la ligne." },
    ),
    clientId: z.string().trim().min(1, "Choisissez un client."),
    issueDate: requiredDate,
    expiryDate: requiredDate,
    saleType: z.enum(QUOTE_SALE_TYPES, "Type de vente inconnu."),
    status: z.enum(QUOTE_STATUSES, "Statut inconnu."),
    specialMention: optionalText(2000, "La mention spéciale est limitée à 2000 caractères."),
    latePenalties: optionalText(
      2000,
      "Les pénalités de retard sont limitées à 2000 caractères.",
    ),
    recoveryFee: amount.refine(
      (value) => value.gte(0),
      "L'indemnité de recouvrement doit être positive ou nulle.",
    ),
    discountText: optionalText(500, "L'escompte est limité à 500 caractères."),
    paymentMethod: z.enum(QUOTE_PAYMENT_METHODS, "Mode de paiement inconnu."),
    paymentAccountId: optionalId,
    lines: z
      .array(quoteLineInputSchema)
      .min(1, "Ajoutez au moins une ligne au devis.")
      .max(100, "Un devis est limité à 100 lignes."),
  })
  .superRefine((quote, ctx) => {
    if (quote.expiryDate.getTime() < quote.issueDate.getTime()) {
      ctx.addIssue({
        code: "custom",
        path: ["expiryDate"],
        message: "La date d'expiration ne peut pas précéder la date d'émission.",
      });
    }
  });

export type QuoteFormValues = z.input<typeof quoteInputSchema>;
export type QuoteSaveInput = z.output<typeof quoteInputSchema>;

/** An empty line for the editor. Every value is a string, ready for the form. */
export function emptyQuoteLine(): QuoteLineFormValues {
  return {
    name: "",
    description: "",
    quantity: "1",
    unit: "UNIT",
    customUnit: "",
    unitPriceHT: "0,00",
    vatRate: "0",
    discountKind: "NONE",
    discountValue: "0",
  };
}

export function emptyQuoteFormValues(today: Date): QuoteFormValues {
  return {
    number: "",
    clientId: "",
    issueDate: toDateOnlyString(today),
    expiryDate: toDateOnlyString(addMonthsClamped(today)),
    saleType: "SERVICE_PROVISION",
    status: "BROUILLON",
    specialMention: "",
    latePenalties: DEFAULT_LATE_PENALTIES,
    recoveryFee: DEFAULT_RECOVERY_FEE,
    discountText: DEFAULT_DISCOUNT_TEXT,
    paymentMethod: "BANK_TRANSFER",
    paymentAccountId: "",
    lines: [emptyQuoteLine()],
  };
}

/** Snapshots ---------------------------------------------------------------------- */

export type SellerSnapshot = {
  name: string;
  legalForm: string | null;
  shareCapital: string | null;
  siren: string | null;
  vatNumber: string | null;
  email: string | null;
  phone: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
  logoDataUrl: string | null;
  bankName: string | null;
  iban: string | null;
  bic: string | null;
};

export type ClientSnapshot = {
  name: string;
  contactName: string | null;
  legalId: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
  email: string | null;
  vatNumber: string | null;
};

/** The bank account printed in a quote's payment block, snapshotted at save. */
export type PaymentAccountSnapshot = {
  label: string;
  bankName: string | null;
  iban: string | null;
  bic: string | null;
};

export type PaymentAccountOption = PaymentAccountSnapshot & { id: string };

export function readPaymentAccountSnapshot(
  value: unknown,
): PaymentAccountSnapshot | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const source = value as Record<string, unknown>;
  const label = snapshotText(source.label);
  if (label === null) {
    return null;
  }

  return {
    label,
    bankName: snapshotText(source.bankName),
    iban: snapshotText(source.iban),
    bic: snapshotText(source.bic),
  };
}

export function paymentAccountSnapshotOf(
  option: PaymentAccountSnapshot,
): PaymentAccountSnapshot {
  return {
    label: option.label,
    bankName: option.bankName,
    iban: option.iban,
    bic: option.bic,
  };
}

/** The legacy seller bank block, for quotes issued before payment accounts existed. */
export function legacyPaymentAccountOf(
  seller: SellerSnapshot,
): PaymentAccountSnapshot | null {
  if (!seller.bankName && !seller.iban && !seller.bic) {
    return null;
  }

  return {
    label: "Compte principal",
    bankName: seller.bankName,
    iban: seller.iban,
    bic: seller.bic,
  };
}

function snapshotText(value: unknown, fallback: string | null = null): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

/** Reads a stored seller snapshot without trusting its shape. */
export function readSellerSnapshot(value: unknown): SellerSnapshot {
  const source = (value ?? {}) as Record<string, unknown>;

  return {
    name: snapshotText(source.name) ?? "—",
    legalForm: snapshotText(source.legalForm),
    shareCapital: snapshotText(source.shareCapital),
    siren: snapshotText(source.siren),
    vatNumber: snapshotText(source.vatNumber),
    email: snapshotText(source.email),
    phone: snapshotText(source.phone),
    addressLine1: snapshotText(source.addressLine1),
    addressLine2: snapshotText(source.addressLine2),
    postalCode: snapshotText(source.postalCode),
    city: snapshotText(source.city),
    country: snapshotText(source.country) ?? "France",
    logoDataUrl: snapshotText(source.logoDataUrl),
    bankName: snapshotText(source.bankName),
    iban: snapshotText(source.iban),
    bic: snapshotText(source.bic),
  };
}

/** The plain client data a quote page hands to the editor (no Decimal, no Date). */
export type QuoteClientOption = {
  id: string;
  name: string;
  archived: boolean;
  contactName: string | null;
  legalId: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
  email: string | null;
  vatNumber: string | null;
};

export function toQuoteClientOption(client: ClientSummary): QuoteClientOption {
  return {
    id: client.id,
    name: client.name,
    archived: client.archived,
    contactName: client.contactName,
    legalId: client.legalId,
    addressLine1: client.addressLine1,
    addressLine2: client.addressLine2,
    postalCode: client.postalCode,
    city: client.city,
    country: client.country,
    email: client.email,
    vatNumber: client.vatNumber,
  };
}

export function clientOptionSnapshot(option: QuoteClientOption): ClientSnapshot {
  return {
    name: option.name,
    contactName: option.contactName,
    legalId: option.legalId,
    addressLine1: option.addressLine1,
    addressLine2: option.addressLine2,
    postalCode: option.postalCode,
    city: option.city,
    country: option.country,
    email: option.email,
    vatNumber: option.vatNumber,
  };
}

/** Reads a stored client snapshot without trusting its shape. */
export function readClientSnapshot(value: unknown): ClientSnapshot {
  const source = (value ?? {}) as Record<string, unknown>;

  return {
    name: snapshotText(source.name) ?? "—",
    contactName: snapshotText(source.contactName),
    legalId: snapshotText(source.legalId),
    addressLine1: snapshotText(source.addressLine1),
    addressLine2: snapshotText(source.addressLine2),
    postalCode: snapshotText(source.postalCode),
    city: snapshotText(source.city),
    country: snapshotText(source.country) ?? "France",
    email: snapshotText(source.email),
    vatNumber: snapshotText(source.vatNumber),
  };
}

/** Records and print view model -------------------------------------------------- */

export type QuoteLineRecord = {
  id?: string;
  position?: number;
  name: string;
  description: string[];
  quantity: Decimal;
  unit: QuoteUnit;
  customUnit: string | null;
  unitPriceHT: Decimal;
  vatRate: Decimal;
  discountKind: QuoteDiscountKind;
  discountValue: Decimal;
};

export type QuoteRecord = {
  id: string;
  clientId: string;
  number: string;
  issueDate: Date;
  expiryDate: Date;
  saleType: QuoteSaleType;
  status: QuoteStatus;
  currency: Currency;
  sellerSnapshot: SellerSnapshot;
  clientSnapshot: ClientSnapshot;
  specialMention: string | null;
  latePenalties: string | null;
  recoveryFee: Decimal;
  discountText: string | null;
  paymentMethod: QuotePaymentMethod;
  paymentAccountId: string | null;
  paymentAccount: PaymentAccountSnapshot | null;
  lines: QuoteLineRecord[];
};

export type QuoteDocumentLine = {
  name: string;
  bullets: string[];
  quantityLabel: string;
  unitLabel: string;
  unitPriceHTLabel: string;
  vatRateLabel: string;
  totalHTLabel: string;
  totalTTCLabel: string;
};

export type QuoteDocumentData = {
  number: string;
  issueDateLabel: string;
  expiryDateLabel: string;
  saleTypeLabel: string;
  statusLabel: string;
  seller: SellerSnapshot;
  client: ClientSnapshot;
  lines: QuoteDocumentLine[];
  vatGroups: { rateLabel: string; vatLabel: string; baseHTLabel: string }[];
  totals: { totalHTLabel: string; totalVATLabel: string; totalTTCLabel: string };
  specialMention: string | null;
  latePenalties: string | null;
  recoveryFeeLabel: string;
  discountText: string | null;
  paymentMethodLabel: string;
  paymentAccount: PaymentAccountSnapshot | null;
  /** The seller's legal line printed at the bottom of every page. */
  legalLine: string;
};

export type QuoteDocumentInput = {
  number: string;
  issueDate: Date;
  expiryDate: Date;
  saleType: QuoteSaleType;
  status: QuoteStatus;
  seller: SellerSnapshot;
  client: ClientSnapshot;
  specialMention: string | null;
  latePenalties: string | null;
  recoveryFee: Decimal;
  discountText: string | null;
  paymentMethod: QuotePaymentMethod;
  paymentAccount: PaymentAccountSnapshot | null;
  lines: QuoteLineRecord[];
  currency: Currency;
};

function legalLineOf(seller: SellerSnapshot, currency: Currency): string {
  const parts: string[] = [];
  if (seller.legalForm) {
    parts.push(
      seller.shareCapital
        ? `${seller.legalForm} au capital social de ${formatAmount(
            new Decimal(seller.shareCapital),
            currency,
          )}`
        : seller.legalForm,
    );
  }
  if (seller.siren) {
    parts.push(`N° SIREN ${seller.siren}`);
  }
  if (seller.vatNumber) {
    parts.push(`N° de TVA ${seller.vatNumber}`);
  }

  return [seller.name, ...parts].filter((part) => part.length > 0).join(" | ");
}

/** The formatted document, shared by the live preview and the PDF renderer. */
export function buildQuoteDocumentData(input: QuoteDocumentInput): QuoteDocumentData {
  const totals = computeQuoteTotals(input.lines);

  return {
    number: input.number,
    issueDateLabel: formatQuoteDate(input.issueDate),
    expiryDateLabel: formatQuoteDate(input.expiryDate),
    saleTypeLabel: QUOTE_SALE_TYPE_LABELS[input.saleType],
    statusLabel: QUOTE_STATUS_LABELS[input.status],
    seller: input.seller,
    client: input.client,
    lines: input.lines.map((line) => {
      const cents = computeLineCents(line);
      return {
        name: line.name,
        bullets: line.description,
        quantityLabel: formatQuantity(line.quantity),
        unitLabel: unitLabel(line.unit, line.customUnit),
        unitPriceHTLabel: formatCents(
          toCents(line.unitPriceHT.mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)),
          input.currency,
        ),
        vatRateLabel: vatRateLabel(line.vatRate),
        totalHTLabel: formatCents(cents.totalHTCents, input.currency),
        totalTTCLabel: formatCents(cents.totalTTCCents, input.currency),
      };
    }),
    vatGroups: totals.vatGroups.map((group) => ({
      rateLabel: vatRateLabel(group.rate),
      vatLabel: formatCents(group.vatCents, input.currency),
      baseHTLabel: formatCents(group.baseHTCents, input.currency),
    })),
    totals: {
      totalHTLabel: formatCents(totals.totalHTCents, input.currency),
      totalVATLabel: formatCents(totals.totalVATCents, input.currency),
      totalTTCLabel: formatCents(totals.totalTTCCents, input.currency),
    },
    specialMention: input.specialMention,
    latePenalties: input.latePenalties,
    recoveryFeeLabel: formatAmount(input.recoveryFee, input.currency),
    discountText: input.discountText,
    paymentMethodLabel: QUOTE_PAYMENT_METHOD_LABELS[input.paymentMethod],
    paymentAccount: input.paymentAccount,
    legalLine: legalLineOf(input.seller, input.currency),
  };
}

export function toQuoteDocumentData(quote: QuoteRecord): QuoteDocumentData {
  return buildQuoteDocumentData({
    number: quote.number,
    issueDate: quote.issueDate,
    expiryDate: quote.expiryDate,
    saleType: quote.saleType,
    status: quote.status,
    seller: quote.sellerSnapshot,
    client: quote.clientSnapshot,
    specialMention: quote.specialMention,
    latePenalties: quote.latePenalties,
    recoveryFee: quote.recoveryFee,
    discountText: quote.discountText,
    paymentMethod: quote.paymentMethod,
    paymentAccount: quote.paymentAccount,
    lines: quote.lines,
    currency: quote.currency,
  });
}

export function toQuoteFormValues(quote: QuoteRecord): QuoteFormValues {
  return {
    number: quote.number,
    clientId: quote.clientId,
    issueDate: toDateOnlyString(quote.issueDate),
    expiryDate: toDateOnlyString(quote.expiryDate),
    saleType: quote.saleType,
    status: quote.status,
    specialMention: quote.specialMention ?? "",
    latePenalties: quote.latePenalties ?? "",
    recoveryFee: quote.recoveryFee.toFixed(2),
    discountText: quote.discountText ?? "",
    paymentMethod: quote.paymentMethod,
    paymentAccountId: quote.paymentAccountId ?? "",
    lines: quote.lines.map((line) => ({
      name: line.name,
      description: line.description.join("\n"),
      quantity: line.quantity.toString(),
      unit: line.unit,
      customUnit: line.customUnit ?? "",
      unitPriceHT: line.unitPriceHT.toFixed(2),
      vatRate: line.vatRate.toString() as QuoteVatRateInput,
      discountKind: line.discountKind,
      discountValue: line.discountValue.toFixed(2),
    })),
  };
}

/** The VAT rates accepted by the form, as strings. */
export type QuoteVatRateInput = (typeof QUOTE_VAT_RATES)[number];

/** A loose parse used by the live preview: an invalid line is skipped, never a crash. */
function previewLine(line: QuoteLineFormValues): QuoteLineRecord | null {
  try {
    const quantity = parseDecimalInput(String(line.quantity).replace(",", "."), 3);
    const unitPriceHT = parseDecimalInput(
      String(line.unitPriceHT).replace(",", "."),
      2,
    );
    const vatRate = new Decimal(String(line.vatRate));
    if (!vatRate.isFinite()) {
      return null;
    }
    const discountKind = line.discountKind ?? "NONE";
    const discountValue =
      discountKind === "NONE"
        ? new Decimal(0)
        : parseDecimalInput(String(line.discountValue).replace(",", "."), 2);

    return {
      name: line.name || "Ligne sans nom",
      description: String(line.description ?? "")
        .split("\n")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
      quantity,
      unit: line.unit,
      customUnit: line.unit === "CUSTOM" ? (line.customUnit || null) : null,
      unitPriceHT,
      vatRate,
      discountKind,
      discountValue,
    };
  } catch {
    return null;
  }
}

/** The total HT of one form line in cents; `null` while the line is incomplete. */
export function previewLineCents(line: QuoteLineFormValues): number | null {
  const parsed = previewLine(line);

  return parsed ? computeLineCents(parsed).totalHTCents : null;
}

/**
 * The live A4 preview, built from the form's raw strings and the selected client.
 *
 * The preview never blocks typing: a malformed line is skipped and the rest of the
 * document still renders. The strict schema runs on save.
 */
export function previewQuoteDocumentData(input: {
  form: QuoteFormValues;
  numberFallback: string;
  seller: SellerSnapshot;
  client: ClientSnapshot;
  paymentAccount: PaymentAccountSnapshot | null;
  currency?: Currency;
}): QuoteDocumentData {
  const currency = input.currency ?? EURO;
  const fallbackToday = new Date();
  const issueDate = safeDate(input.form.issueDate) ?? fallbackToday;
  const expiryDate = safeDate(input.form.expiryDate) ?? addMonthsClamped(issueDate);
  const recoveryFee = safeAmount(input.form.recoveryFee) ?? new Decimal(0);
  const saleType = (QUOTE_SALE_TYPES as readonly string[]).includes(input.form.saleType)
    ? input.form.saleType
    : "SERVICE_PROVISION";
  const status = (QUOTE_STATUSES as readonly string[]).includes(input.form.status)
    ? input.form.status
    : "BROUILLON";
  const paymentMethod = (
    QUOTE_PAYMENT_METHODS as readonly string[]
  ).includes(input.form.paymentMethod)
    ? input.form.paymentMethod
    : "BANK_TRANSFER";

  return buildQuoteDocumentData({
    number: input.form.number?.trim() || input.numberFallback,
    issueDate,
    expiryDate,
    saleType,
    status,
    seller: input.seller,
    client: input.client,
    specialMention: input.form.specialMention || null,
    latePenalties: input.form.latePenalties || null,
    recoveryFee,
    discountText: input.form.discountText || null,
    paymentMethod,
    paymentAccount: input.paymentAccount,
    lines: input.form.lines
      .map(previewLine)
      .filter((line): line is QuoteLineRecord => line !== null),
    currency,
  });
}

function safeDate(value: string): Date | null {
  try {
    return parseDateOnly(value);
  } catch {
    return null;
  }
}

function safeAmount(value: string): Decimal | null {
  try {
    return parseDecimalInput(String(value).replace(",", "."), 2);
  } catch {
    return null;
  }
}

/** The total TTC of a stored quote, for the list and the JSON export. */
export function quoteTotalTTCCents(quote: QuoteRecord): number {
  return computeQuoteTotals(quote.lines).totalTTCCents;
}
