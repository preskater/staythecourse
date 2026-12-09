import Decimal from "decimal.js";
import { z } from "zod";
import { optionalAmount, optionalId, optionalText } from "@/lib/validation";
import {
  DEFAULT_DISCOUNT_TEXT,
  DEFAULT_LATE_PENALTIES,
  DEFAULT_RECOVERY_FEE,
  numberPatternError,
  QUOTE_PAYMENT_METHODS,
  type PaymentAccountOption,
  type QuoteNumbering,
  type QuotePaymentMethod,
  type SellerSnapshot,
} from "./quotes";

/**
 * The seller ("émetteur") block and the quote defaults.
 *
 * One row per workspace. A quote snapshots these values when it is created, so editing
 * the settings never rewrites a document. The logo travels as a data URL, resized by
 * the browser before upload: the app has no file store, and the snapshot stays small.
 */

export type SellerSettingRecord = {
  workspaceId: string;
  name: string;
  legalForm: string | null;
  shareCapital: Decimal | null;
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
  defaultPaymentMethod: QuotePaymentMethod;
  defaultPaymentAccountId: string | null;
  defaultSpecialMention: string | null;
  defaultLatePenalties: string | null;
  defaultRecoveryFee: Decimal;
  defaultDiscountText: string | null;
  numberPrefix: string;
  numberPattern: string;
  counter: number;
  counterYear: number | null;
  resetYearly: boolean;
  createdAt: Date;
  updatedAt: Date;
};



const LOGO_MAX_LENGTH = 90_000;
const LOGO_PREFIX = /^data:image\/(png|jpeg|webp);base64,/;

/**
 * A logo data URL: only the three raster formats the preview and Chromium both render
 * safely, and a size cap so a snapshot stays a few tens of kilobytes.
 */
export function logoError(value: string | null): string | null {
  if (!value) {
    return null;
  }
  if (!LOGO_PREFIX.test(value)) {
    return "Le logo doit être une image PNG, JPEG ou WebP.";
  }
  if (value.length > LOGO_MAX_LENGTH) {
    return "Le logo est trop volumineux (64 Ko maximum après redimensionnement).";
  }

  return null;
}

const logoField = optionalText(
  LOGO_MAX_LENGTH,
  "Le logo est trop volumineux (64 Ko maximum après redimensionnement).",
).refine((value) => logoError(value) === null, {
  message: "Le logo doit être une image PNG, JPEG ou WebP.",
});

const shareCapitalField = optionalAmount.refine(
  (value) => value === null || value.gte(0),
  "Le capital social doit être positif ou nul.",
);

const recoveryFeeField = z
  .string()
  .trim()
  .min(1, "L'indemnité de recouvrement est requise.")
  .transform((value, ctx) => {
    const normalized = value.replace(/[\s  ]/g, "").replace(",", ".");
    if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
      ctx.addIssue({
        code: "custom",
        message: "Montant invalide. Exemples acceptés : 40, 40,00.",
      });
      return z.NEVER;
    }
    return new Decimal(normalized);
  });

const counterField = z
  .string()
  .trim()
  .regex(/^\d+$/, "Le compteur doit être un nombre entier positif.")
  .transform(Number);

export const sellerSettingInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Le nom de l'émetteur est requis.")
    .max(120, "Le nom est limité à 120 caractères."),
  legalForm: optionalText(120, "La forme juridique est limitée à 120 caractères."),
  shareCapital: shareCapitalField,
  siren: optionalText(40, "Le SIREN est limité à 40 caractères."),
  vatNumber: optionalText(40, "Le numéro de TVA est limité à 40 caractères."),
  email: optionalText(160, "L'adresse e-mail est limitée à 160 caractères.").refine(
    (value) => value === null || z.email().safeParse(value).success,
    { message: "Adresse e-mail invalide." },
  ),
  phone: optionalText(40, "Le téléphone est limité à 40 caractères."),
  addressLine1: optionalText(160, "L'adresse est limitée à 160 caractères."),
  addressLine2: optionalText(160, "La seconde ligne est limitée à 160 caractères."),
  postalCode: optionalText(20, "Le code postal est limité à 20 caractères."),
  city: optionalText(120, "La ville est limitée à 120 caractères."),
  country: optionalText(80, "Le pays est limité à 80 caractères."),
  logoDataUrl: logoField,
  defaultPaymentMethod: z.enum(QUOTE_PAYMENT_METHODS, "Mode de paiement inconnu."),
  defaultPaymentAccountId: optionalId,
  defaultSpecialMention: optionalText(
    2000,
    "La mention spéciale est limitée à 2000 caractères.",
  ),
  defaultLatePenalties: optionalText(
    2000,
    "Les pénalités de retard sont limitées à 2000 caractères.",
  ),
  defaultRecoveryFee: recoveryFeeField,
  defaultDiscountText: optionalText(500, "L'escompte est limité à 500 caractères."),
  numberPrefix: optionalText(10, "Le préfixe est limité à 10 caractères."),
  numberPattern: z
    .string()
    .trim()
    .min(1, "Le modèle de numérotation est requis.")
    .refine((value) => numberPatternError(value) === null, {
      message:
        "Modèle invalide. Jetons acceptés : {PREFIX}, {YYYY}, {MM}, {SEQ:n}.",
    }),
  counter: counterField,
  resetYearly: z.boolean(),
});

export type ValidatedSellerSettingInput = z.output<typeof sellerSettingInputSchema>;
export type SellerSettingFormValues = z.input<typeof sellerSettingInputSchema>;

/** The numbering part of a setting, as the numbering helpers expect it. */
export function numberingOf(setting: {
  numberPrefix: string;
  numberPattern: string;
  counter: number;
  counterYear: number | null;
  resetYearly: boolean;
}): QuoteNumbering {
  return {
    prefix: setting.numberPrefix,
    pattern: setting.numberPattern,
    counter: setting.counter,
    counterYear: setting.counterYear,
    resetYearly: setting.resetYearly,
  };
}

/**
 * The counter effectively in force this year. With a yearly reset, a counter left over
 * from another year is worth zero: the next number starts at 1.
 */
export function effectiveCounter(
  setting: {
    counter: number;
    counterYear: number | null;
    resetYearly: boolean;
  },
  year: number,
): number {
  return setting.resetYearly && setting.counterYear !== year ? 0 : setting.counter;
}

export function toSellerSettingFormValues(
  setting: SellerSettingRecord | null,
  year: number,
): SellerSettingFormValues {
  return {
    name: setting?.name ?? "",
    legalForm: setting?.legalForm ?? "",
    shareCapital: setting?.shareCapital?.toFixed(2) ?? "",
    siren: setting?.siren ?? "",
    vatNumber: setting?.vatNumber ?? "",
    email: setting?.email ?? "",
    phone: setting?.phone ?? "",
    addressLine1: setting?.addressLine1 ?? "",
    addressLine2: setting?.addressLine2 ?? "",
    postalCode: setting?.postalCode ?? "",
    city: setting?.city ?? "",
    country: setting?.country ?? "France",
    logoDataUrl: setting?.logoDataUrl ?? "",
    defaultPaymentMethod: setting?.defaultPaymentMethod ?? "BANK_TRANSFER",
    defaultPaymentAccountId: setting?.defaultPaymentAccountId ?? "",
    defaultSpecialMention: setting?.defaultSpecialMention ?? "",
    defaultLatePenalties: setting?.defaultLatePenalties ?? DEFAULT_LATE_PENALTIES,
    defaultRecoveryFee:
      setting?.defaultRecoveryFee.toFixed(2) ?? DEFAULT_RECOVERY_FEE,
    defaultDiscountText: setting?.defaultDiscountText ?? DEFAULT_DISCOUNT_TEXT,
    numberPrefix: setting?.numberPrefix ?? "D",
    numberPattern: setting?.numberPattern ?? "{PREFIX}-{YYYY}-{SEQ:4}",
    counter: String(setting ? effectiveCounter(setting, year) : 0),
    resetYearly: setting?.resetYearly ?? true,
  };
}

/** The seller block copied into a quote at creation. */
export function toSellerSnapshot(setting: SellerSettingRecord): SellerSnapshot {
  return {
    name: setting.name,
    legalForm: setting.legalForm,
    shareCapital: setting.shareCapital?.toFixed(2) ?? null,
    siren: setting.siren,
    vatNumber: setting.vatNumber,
    email: setting.email,
    phone: setting.phone,
    addressLine1: setting.addressLine1,
    addressLine2: setting.addressLine2,
    postalCode: setting.postalCode,
    city: setting.city,
    country: setting.country,
    logoDataUrl: setting.logoDataUrl,
    bankName: setting.bankName,
    iban: setting.iban,
    bic: setting.bic,
  };
}

export type SellerSettingWriteInput = ValidatedSellerSettingInput & {
  counterYear: number;
  country: string;
};

/** A selectable bank account row, with its identifier. */
export type PaymentAccountRecord = {
  id: string;
  label: string;
  bankName: string | null;
  iban: string | null;
  bic: string | null;
};

export const paymentAccountInputSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, "Le nom du compte est requis.")
    .max(80, "Le nom du compte est limité à 80 caractères."),
  bankName: optionalText(120, "La banque est limitée à 120 caractères."),
  iban: optionalText(40, "L'IBAN est limité à 40 caractères."),
  bic: optionalText(20, "Le BIC est limité à 20 caractères."),
});

export const paymentAccountUpdateSchema = paymentAccountInputSchema.extend({
  id: z.string().trim().min(1, "Identifiant manquant."),
});

export type PaymentAccountWriteInput = z.output<typeof paymentAccountInputSchema>;
export type PaymentAccountFormValues = z.input<typeof paymentAccountInputSchema>;

export function toPaymentAccountOption(
  account: PaymentAccountRecord,
): PaymentAccountOption {
  return {
    id: account.id,
    label: account.label,
    bankName: account.bankName,
    iban: account.iban,
    bic: account.bic,
  };
}
