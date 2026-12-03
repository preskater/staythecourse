"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { FormFeedback, SubmitButton, useRecordedAction } from "@/components/forms";
import { Field, inputClass } from "@/components/ui";
import {
  paymentAccountInputSchema,
  type PaymentAccountFormValues,
  type PaymentAccountRecord,
} from "@/modules/micro-business/seller-settings";
import { savePaymentAccountAction } from "../quote-actions";

function defaultsOf(account?: PaymentAccountRecord | null): PaymentAccountFormValues {
  return {
    label: account?.label ?? "",
    bankName: account?.bankName ?? "",
    iban: account?.iban ?? "",
    bic: account?.bic ?? "",
  };
}

/**
 * One bank account of the emitter: a label and the details printed on quotes.
 *
 * The same form creates and edits; the identifier travels separately so it is never
 * confused with the editable fields.
 */
export function PaymentAccountForm({
  account,
}: {
  account?: PaymentAccountRecord | null;
}) {
  const form = useForm<PaymentAccountFormValues>({
    resolver: zodResolver(paymentAccountInputSchema, undefined, { raw: true }),
    defaultValues: defaultsOf(account),
  });
  const { result, submit } = useRecordedAction(form, (values) =>
    account
      ? savePaymentAccountAction({ ...values, id: account.id })
      : savePaymentAccountAction(values),
  );
  const { errors, isSubmitting } = form.formState;

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" noValidate>
      <Field label="Nom du compte" htmlFor="account-label" error={errors.label?.message}>
        <input
          id="account-label"
          className={inputClass}
          autoComplete="off"
          {...form.register("label")}
        />
      </Field>

      <Field label="Banque" htmlFor="account-bank" error={errors.bankName?.message} hint="Facultatif.">
        <input
          id="account-bank"
          className={inputClass}
          autoComplete="off"
          {...form.register("bankName")}
        />
      </Field>

      <Field label="IBAN" htmlFor="account-iban" error={errors.iban?.message} hint="Facultatif.">
        <input
          id="account-iban"
          className={inputClass}
          autoComplete="off"
          {...form.register("iban")}
        />
      </Field>

      <Field label="BIC" htmlFor="account-bic" error={errors.bic?.message} hint="Facultatif.">
        <input
          id="account-bic"
          className={inputClass}
          autoComplete="off"
          {...form.register("bic")}
        />
      </Field>

      <div className="sm:col-span-2">
        <SubmitButton
          label={account ? "Enregistrer le compte" : "Ajouter le compte"}
          pending={isSubmitting}
        />
      </div>

      <div className="sm:col-span-2">
        <FormFeedback
          result={result}
          successMessage={account ? "Compte mis à jour." : "Compte ajouté."}
        />
      </div>
    </form>
  );
}
