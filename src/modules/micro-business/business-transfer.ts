import { z } from "zod";
import { parseDateOnly } from "@/lib/dates";
import type { ClientSummary } from "./domain";
import {
  numberPatternError,
  QUOTE_DISCOUNT_KINDS,
  QUOTE_PAYMENT_METHODS,
  QUOTE_SALE_TYPES,
  QUOTE_STATUSES,
  QUOTE_UNITS,
  QUOTE_VAT_RATES,
  type QuoteRecord,
} from "./quotes";
import {
  toSellerSnapshot,
  type PaymentAccountRecord,
  type SellerSettingRecord,
} from "./seller-settings";

/**
 * JSON backup of the quote data: seller settings, clients, quotes and lines.
 *
 * Imports are additive by design: a client is matched by name, a quote by number, and
 * an existing quote is skipped rather than overwritten. The seller settings are the one
 * explicit replacement, because they are a single configuration row. Nothing is ever
 * deleted by an import.
 *
 * The schema is a trust boundary: every identifier, enum, amount and date is checked,
 * and the route caps the request body before parsing.
 */

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format AAAA-MM-JJ.")
  .refine((value) => {
    try {
      parseDateOnly(value);
      return true;
    } catch {
      return false;
    }
  }, "Date invalide.");

const amountString = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "Montant attendu avec au plus 2 décimales.");
const quantityString = z
  .string()
  .regex(/^\d+(\.\d{1,3})?$/, "Quantité attendue avec au plus 3 décimales.");

const logoDataUrl = z
  .string()
  .max(90_000, "Le logo dépasse 64 Ko après redimensionnement.")
  .regex(/^data:image\/(png|jpeg|webp);base64,/, "Logo PNG, JPEG ou WebP attendu.")
  .nullable();

const sellerSnapshotSchema = z.object({
  name: z.string().min(1),
  legalForm: z.string().nullable(),
  shareCapital: amountString.nullable(),
  siren: z.string().nullable(),
  vatNumber: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  addressLine1: z.string().nullable(),
  addressLine2: z.string().nullable(),
  postalCode: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string(),
  logoDataUrl,
  bankName: z.string().nullable(),
  iban: z.string().nullable(),
  bic: z.string().nullable(),
});

const clientSnapshotSchema = z.object({
  name: z.string().min(1),
  contactName: z.string().nullable(),
  legalId: z.string().nullable(),
  addressLine1: z.string().nullable(),
  addressLine2: z.string().nullable(),
  postalCode: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string(),
  email: z.string().nullable(),
  vatNumber: z.string().nullable(),
});

const clientExportSchema = z.object({
  name: z.string().min(1).max(120),
  contactName: z.string().nullable(),
  email: z.string().nullable(),
  notes: z.string().nullable(),
  legalId: z.string().nullable(),
  addressLine1: z.string().nullable(),
  addressLine2: z.string().nullable(),
  postalCode: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string(),
  vatNumber: z.string().nullable(),
});

const paymentAccountSchema = z.object({
  label: z.string().min(1).max(80),
  bankName: z.string().nullable(),
  iban: z.string().nullable(),
  bic: z.string().nullable(),
});

const lineExportSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.array(z.string().max(400)).max(200),
  quantity: quantityString,
  unit: z.enum(QUOTE_UNITS),
  customUnit: z.string().nullable(),
  unitPriceHT: amountString,
  vatRate: z.enum(QUOTE_VAT_RATES),
  discountKind: z.enum(QUOTE_DISCOUNT_KINDS),
  discountValue: amountString,
});

const quoteExportSchema = z.object({
  number: z.string().min(1).max(40),
  issueDate: dateString,
  expiryDate: dateString,
  saleType: z.enum(QUOTE_SALE_TYPES),
  status: z.enum(QUOTE_STATUSES),
  currency: z.literal("EUR"),
  sellerSnapshot: sellerSnapshotSchema,
  clientSnapshot: clientSnapshotSchema,
  specialMention: z.string().nullable(),
  latePenalties: z.string().nullable(),
  recoveryFee: amountString,
  discountText: z.string().nullable(),
  paymentMethod: z.enum(QUOTE_PAYMENT_METHODS).default("BANK_TRANSFER"),
  paymentAccount: paymentAccountSchema.nullable().default(null),
  lines: z.array(lineExportSchema).min(1).max(200),
});

export const businessTransferSchema = z
  .object({
    version: z.literal(1),
    exportedAt: z.string().optional(),
    seller: sellerSnapshotSchema.extend({
      defaults: z.object({
        specialMention: z.string().nullable(),
        latePenalties: z.string().nullable(),
        recoveryFee: amountString,
        discountText: z.string().nullable(),
        numberPrefix: z.string().max(10),
        numberPattern: z
          .string()
          .max(80)
          .refine((value) => numberPatternError(value) === null, {
            message: "Modèle de numérotation invalide.",
          }),
        counter: z.number().int().min(0),
        counterYear: z.number().int().nullable(),
        resetYearly: z.boolean(),
        defaultPaymentMethod: z.enum(QUOTE_PAYMENT_METHODS).default("BANK_TRANSFER"),
        defaultPaymentAccountLabel: z.string().nullable().default(null),
      }),
    }),
    clients: z.array(clientExportSchema).max(1000),
    paymentAccounts: z.array(paymentAccountSchema).max(100).default([]),
    quotes: z.array(quoteExportSchema).max(5000),
  })
  .superRefine((payload, ctx) => {
    // A duplicate would make the import order-dependent; refuse it before the
    // transaction instead of silently keeping the first or the last row.
    const names = new Set<string>();
    payload.clients.forEach((client, index) => {
      if (names.has(client.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["clients", index, "name"],
          message: "Deux clients portent le même nom dans le fichier.",
        });
      }
      names.add(client.name);
    });

    const numbers = new Set<string>();
    payload.quotes.forEach((quote, index) => {
      if (numbers.has(quote.number)) {
        ctx.addIssue({
          code: "custom",
          path: ["quotes", index, "number"],
          message: "Deux devis portent le même numéro dans le fichier.",
        });
      }
      numbers.add(quote.number);
      if (quote.expiryDate < quote.issueDate) {
        ctx.addIssue({
          code: "custom",
          path: ["quotes", index, "expiryDate"],
          message: "La date d'expiration précède la date d'émission.",
        });
      }
    });

    const labels = new Set<string>();
    payload.paymentAccounts.forEach((account, index) => {
      if (labels.has(account.label)) {
        ctx.addIssue({
          code: "custom",
          path: ["paymentAccounts", index, "label"],
          message: "Deux comptes portent le même nom dans le fichier.",
        });
      }
      labels.add(account.label);
    });
  });

export type BusinessTransfer = z.output<typeof businessTransferSchema>;
export type BusinessTransferQuote = z.output<typeof quoteExportSchema>;
export type BusinessTransferClient = z.output<typeof clientExportSchema>;

function clientExportOf(client: ClientSummary): BusinessTransferClient {
  return {
    name: client.name,
    contactName: client.contactName,
    email: client.email,
    notes: client.notes,
    legalId: client.legalId,
    addressLine1: client.addressLine1,
    addressLine2: client.addressLine2,
    postalCode: client.postalCode,
    city: client.city,
    country: client.country,
    vatNumber: client.vatNumber,
  };
}

function quoteExportOf(quote: QuoteRecord): BusinessTransferQuote {
  return {
    number: quote.number,
    issueDate: quote.issueDate.toISOString().slice(0, 10),
    expiryDate: quote.expiryDate.toISOString().slice(0, 10),
    saleType: quote.saleType,
    status: quote.status,
    currency: "EUR",
    sellerSnapshot: quote.sellerSnapshot,
    clientSnapshot: quote.clientSnapshot,
    specialMention: quote.specialMention,
    latePenalties: quote.latePenalties,
    recoveryFee: quote.recoveryFee.toFixed(2),
    discountText: quote.discountText,
    paymentMethod: quote.paymentMethod,
    paymentAccount: quote.paymentAccount,
    lines: quote.lines.map((line) => ({
      name: line.name,
      description: line.description,
      quantity: line.quantity.toString(),
      unit: line.unit,
      customUnit: line.customUnit,
      unitPriceHT: line.unitPriceHT.toFixed(2),
      vatRate: line.vatRate.toString() as (typeof QUOTE_VAT_RATES)[number],
      discountKind: line.discountKind,
      discountValue: line.discountValue.toFixed(2),
    })),
  };
}

export function buildBusinessTransfer(input: {
  seller: SellerSettingRecord;
  clients: readonly ClientSummary[];
  quotes: readonly QuoteRecord[];
  paymentAccounts?: readonly PaymentAccountRecord[];
}): BusinessTransfer {
  const accounts = input.paymentAccounts ?? [];
  const defaultAccount =
    accounts.find(
      (account) => account.id === input.seller.defaultPaymentAccountId,
    ) ?? null;

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    seller: {
      ...toSellerSnapshot(input.seller),
      defaults: {
        specialMention: input.seller.defaultSpecialMention,
        latePenalties: input.seller.defaultLatePenalties,
        recoveryFee: input.seller.defaultRecoveryFee.toFixed(2),
        discountText: input.seller.defaultDiscountText,
        numberPrefix: input.seller.numberPrefix,
        numberPattern: input.seller.numberPattern,
        counter: input.seller.counter,
        counterYear: input.seller.counterYear,
        resetYearly: input.seller.resetYearly,
        defaultPaymentMethod: input.seller.defaultPaymentMethod,
        defaultPaymentAccountLabel: defaultAccount?.label ?? null,
      },
    },
    clients: input.clients.map(clientExportOf),
    paymentAccounts: accounts.map((account) => ({
      label: account.label,
      bankName: account.bankName,
      iban: account.iban,
      bic: account.bic,
    })),
    quotes: input.quotes.map(quoteExportOf),
  };
}

export type BusinessTransferParse =
  | { ok: true; data: BusinessTransfer }
  | { ok: false; message: string };

export function parseBusinessTransfer(value: unknown): BusinessTransferParse {
  const parsed = businessTransferSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      message:
        "Le fichier ne correspond pas au format d'export des devis. Rien n'a été importé.",
    };
  }

  return { ok: true, data: parsed.data };
}
