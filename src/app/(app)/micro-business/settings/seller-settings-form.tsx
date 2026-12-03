"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { FormFeedback, SubmitButton, useRecordedAction } from "@/components/forms";
import { Field, inputClass, Notice } from "@/components/ui";
import {
  DEFAULT_LOGO_DATA_URL,
  nextQuoteNumber,
  numberPatternError,
  QUOTE_PAYMENT_METHODS,
  QUOTE_PAYMENT_METHOD_LABELS,
  type PaymentAccountOption,
} from "@/modules/micro-business/quotes";
import {
  logoError,
  sellerSettingInputSchema,
  type SellerSettingFormValues,
} from "@/modules/micro-business/seller-settings";
import { saveSellerSettingsAction } from "../quote-actions";

const MAX_LOGO_FILE = 5_000_000;
const LOGO_SIZE = 256;

/** Reads and downscales a logo in the browser, so the stored data URL stays small. */
function resizeLogo(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const ratio = Math.min(1, LOGO_SIZE / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * ratio));
      canvas.height = Math.max(1, Math.round(image.height * ratio));
      const context = canvas.getContext("2d");
      if (!context) {
        URL.revokeObjectURL(url);
        reject(new Error("canvas"));
        return;
      }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/webp", 0.8));
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("image"));
    };
    image.src = url;
  });
}

/**
 * The seller block and the quote defaults.
 *
 * The logo is resized to 256 px and encoded as a data URL: no file store or volume is
 * introduced, and the quote snapshot stays small. The counter shown is the effective
 * counter for the current year; saving writes it with the current year, which is what
 * makes the yearly reset predictable.
 */
export function SellerSettingsForm({
  initialValues,
  year,
  month,
  paymentAccounts,
}: {
  initialValues: SellerSettingFormValues;
  year: number;
  month: number;
  paymentAccounts: readonly PaymentAccountOption[];
}) {
  const form = useForm<SellerSettingFormValues>({
    resolver: zodResolver(sellerSettingInputSchema, undefined, { raw: true }),
    defaultValues: initialValues,
  });
  const { result, submit } = useRecordedAction(form, saveSellerSettingsAction, {
    keepValues: true,
  });
  const { errors, isSubmitting } = form.formState;
  const [logoMessage, setLogoMessage] = useState<string | null>(null);

  const logo = useWatch({ control: form.control, name: "logoDataUrl" }) ?? "";
  const pattern = useWatch({ control: form.control, name: "numberPattern" }) ?? "";
  const prefix = useWatch({ control: form.control, name: "numberPrefix" }) ?? "";
  const resetYearly = useWatch({ control: form.control, name: "resetYearly" });
  const patternError = numberPatternError(pattern);
  const counter = Number(useWatch({ control: form.control, name: "counter" }));
  const preview =
    patternError || !Number.isInteger(counter) || counter < 0
      ? null
      : nextQuoteNumber(
          {
            prefix,
            pattern,
            counter,
            counterYear: year,
            resetYearly,
          },
          year,
          month,
        );

  async function onLogoSelected(file: File | undefined): Promise<void> {
    setLogoMessage(null);
    if (!file) {
      return;
    }
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      setLogoMessage("Choisissez une image PNG, JPEG ou WebP.");
      return;
    }
    if (file.size > MAX_LOGO_FILE) {
      setLogoMessage("L'image est trop lourde (5 Mo maximum avant redimensionnement).");
      return;
    }

    try {
      const dataUrl = await resizeLogo(file);
      const problem = logoError(dataUrl);
      if (problem) {
        setLogoMessage(problem);
        return;
      }
      form.setValue("logoDataUrl", dataUrl, { shouldDirty: true });
    } catch {
      setLogoMessage("L'image n'a pas pu être lue.");
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          Émetteur
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Nom" htmlFor="seller-name" error={errors.name?.message}>
            <input id="seller-name" className={inputClass} autoComplete="off" {...form.register("name")} />
          </Field>
          <Field
            label="Forme juridique"
            htmlFor="seller-legal-form"
            error={errors.legalForm?.message}
            hint="Par exemple « SAS, société par actions simplifiée »."
          >
            <input
              id="seller-legal-form"
              className={inputClass}
              autoComplete="off"
              {...form.register("legalForm")}
            />
          </Field>
          <Field label="Capital social" htmlFor="seller-capital" error={errors.shareCapital?.message}>
            <input
              id="seller-capital"
              inputMode="decimal"
              className={inputClass}
              {...form.register("shareCapital")}
            />
          </Field>
          <Field label="SIREN" htmlFor="seller-siren" error={errors.siren?.message}>
            <input id="seller-siren" className={inputClass} autoComplete="off" {...form.register("siren")} />
          </Field>
          <Field label="N° de TVA" htmlFor="seller-vat" error={errors.vatNumber?.message}>
            <input id="seller-vat" className={inputClass} autoComplete="off" {...form.register("vatNumber")} />
          </Field>
          <Field label="E-mail" htmlFor="seller-email" error={errors.email?.message}>
            <input
              id="seller-email"
              type="email"
              className={inputClass}
              autoComplete="off"
              {...form.register("email")}
            />
          </Field>
          <Field label="Téléphone" htmlFor="seller-phone" error={errors.phone?.message} hint="Facultatif.">
            <input id="seller-phone" className={inputClass} autoComplete="off" {...form.register("phone")} />
          </Field>
          <Field label="Pays" htmlFor="seller-country" error={errors.country?.message}>
            <input id="seller-country" className={inputClass} autoComplete="off" {...form.register("country")} />
          </Field>
          <Field label="Adresse" htmlFor="seller-address-1" error={errors.addressLine1?.message}>
            <input
              id="seller-address-1"
              className={inputClass}
              autoComplete="off"
              {...form.register("addressLine1")}
            />
          </Field>
          <Field
            label="Complément d'adresse"
            htmlFor="seller-address-2"
            error={errors.addressLine2?.message}
          >
            <input
              id="seller-address-2"
              className={inputClass}
              autoComplete="off"
              {...form.register("addressLine2")}
            />
          </Field>
          <Field label="Code postal" htmlFor="seller-postal-code" error={errors.postalCode?.message}>
            <input
              id="seller-postal-code"
              className={inputClass}
              autoComplete="off"
              {...form.register("postalCode")}
            />
          </Field>
          <Field label="Ville" htmlFor="seller-city" error={errors.city?.message}>
            <input id="seller-city" className={inputClass} autoComplete="off" {...form.register("city")} />
          </Field>
        </div>

        <Field
          label="Logo"
          htmlFor="seller-logo"
          error={errors.logoDataUrl?.message}
          hint={logo ? "Logo personnalisé." : "Logo par défaut ; importez une image pour le remplacer."}
        >
          <div className="flex flex-wrap items-center gap-3">
            {/* eslint-disable-next-line @next/next/no-img-element -- a local data URL needs no optimizer */}
            <img
              src={logo || DEFAULT_LOGO_DATA_URL}
              alt={logo ? "Logo de l'émetteur" : "Logo par défaut"}
              className="h-16 w-16 rounded border border-zinc-200 object-contain dark:border-zinc-800"
            />
            <input
              id="seller-logo"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(event) => {
                void onLogoSelected(event.target.files?.[0]);
                event.target.value = "";
              }}
              className="text-sm"
            />
            {logo ? (
              <button
                type="button"
                onClick={() => form.setValue("logoDataUrl", "", { shouldDirty: true })}
                className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                Supprimer le logo
              </button>
            ) : null}
          </div>
        </Field>
        {logoMessage ? <Notice tone="error">{logoMessage}</Notice> : null}
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          Paiement
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Mode de paiement par défaut"
            htmlFor="seller-payment-method"
            error={errors.defaultPaymentMethod?.message}
          >
            <select
              id="seller-payment-method"
              className={inputClass}
              {...form.register("defaultPaymentMethod")}
            >
              {QUOTE_PAYMENT_METHODS.map((method) => (
                <option key={method} value={method}>
                  {QUOTE_PAYMENT_METHOD_LABELS[method]}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="Compte bancaire par défaut"
            htmlFor="seller-payment-account"
            error={errors.defaultPaymentAccountId?.message}
            hint="Proposé par un nouveau devis. Les comptes eux-mêmes se gèrent plus bas."
          >
            <select
              id="seller-payment-account"
              className={inputClass}
              {...form.register("defaultPaymentAccountId")}
            >
              <option value="">Aucun compte</option>
              {paymentAccounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.label}
                  {account.iban ? ` — ${account.iban}` : ""}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          Mentions par défaut
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field
              label="Mention spéciale"
              htmlFor="seller-special-mention"
              error={errors.defaultSpecialMention?.message}
              hint="Préremplie dans un nouveau devis quand la TVA est à 0."
            >
              <textarea
                id="seller-special-mention"
                className={`${inputClass} min-h-16`}
                rows={3}
                {...form.register("defaultSpecialMention")}
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field
              label="Pénalités de retard"
              htmlFor="seller-late-penalties"
              error={errors.defaultLatePenalties?.message}
            >
              <textarea
                id="seller-late-penalties"
                className={`${inputClass} min-h-16`}
                rows={3}
                {...form.register("defaultLatePenalties")}
              />
            </Field>
          </div>
          <Field
            label="Indemnité de recouvrement"
            htmlFor="seller-recovery-fee"
            error={errors.defaultRecoveryFee?.message}
          >
            <input
              id="seller-recovery-fee"
              inputMode="decimal"
              className={inputClass}
              {...form.register("defaultRecoveryFee")}
            />
          </Field>
          <Field label="Escompte" htmlFor="seller-discount-text" error={errors.defaultDiscountText?.message}>
            <input
              id="seller-discount-text"
              className={inputClass}
              autoComplete="off"
              {...form.register("defaultDiscountText")}
            />
          </Field>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          Numérotation
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Préfixe" htmlFor="seller-number-prefix" error={errors.numberPrefix?.message}>
            <input
              id="seller-number-prefix"
              className={inputClass}
              autoComplete="off"
              {...form.register("numberPrefix")}
            />
          </Field>
          <Field
            label="Modèle"
            htmlFor="seller-number-pattern"
            error={errors.numberPattern?.message ?? patternError ?? undefined}
            hint="Jetons : {PREFIX}, {YYYY}, {MM}, {SEQ:4}."
          >
            <input
              id="seller-number-pattern"
              className={`${inputClass} font-mono`}
              autoComplete="off"
              {...form.register("numberPattern")}
            />
          </Field>
          <Field
            label="Compteur"
            htmlFor="seller-counter"
            error={errors.counter?.message}
            hint="Dernier numéro attribué pour l'année en cours."
          >
            <input
              id="seller-counter"
              type="number"
              min={0}
              step={1}
              className={inputClass}
              {...form.register("counter")}
            />
          </Field>
          <label className="flex items-start gap-2 pt-6 text-sm">
            <input type="checkbox" className="mt-1" {...form.register("resetYearly")} />
            <span>Remettre le compteur à zéro chaque année</span>
          </label>
        </div>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Prochain numéro :{" "}
          <span className="font-mono font-medium">{preview ?? "—"}</span>
        </p>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton label="Enregistrer les paramètres" pending={isSubmitting} />
      </div>
      <FormFeedback result={result} successMessage="Paramètres enregistrés." />
    </form>
  );
}
