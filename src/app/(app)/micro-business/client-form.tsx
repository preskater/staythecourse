"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { FormFeedback, SubmitButton, useRecordedAction } from "@/components/forms";
import { Field, inputClass } from "@/components/ui";
import { clientInputSchema, type ClientInput } from "@/modules/micro-business/domain";
import { createClientAction, updateClientAction } from "./actions";

/** String-only initial values: the id is not part of the validated creation payload. */
export type ClientFormValues = {
  id: string;
  name: string;
  contactName: string;
  email: string;
  notes: string;
  legalId: string;
  addressLine1: string;
  addressLine2: string;
  postalCode: string;
  city: string;
  country: string;
  vatNumber: string;
};

const EMPTY: Omit<ClientFormValues, "id"> = {
  name: "",
  contactName: "",
  email: "",
  notes: "",
  legalId: "",
  addressLine1: "",
  addressLine2: "",
  postalCode: "",
  city: "",
  country: "France",
  vatNumber: "",
};

function formDefaults(client?: ClientFormValues | null): ClientInput {
  const values = client ?? EMPTY;

  return {
    name: values.name,
    contactName: values.contactName,
    email: values.email,
    notes: values.notes,
    legalId: values.legalId,
    addressLine1: values.addressLine1,
    addressLine2: values.addressLine2,
    postalCode: values.postalCode,
    city: values.city,
    country: values.country,
    vatNumber: values.vatNumber,
  };
}

/**
 * Creates or edits a client.
 *
 * An archived client can still be edited: archiving hides it from the entry forms, it
 * does not freeze its details. The address and legal identifiers are printed on quotes;
 * they stay optional because a client may be an individual.
 */
export function ClientForm({
  client,
  onCreated,
}: {
  client?: ClientFormValues | null;
  /** Called with the new id after an inline creation (quote editor). */
  onCreated?: (clientId: string) => void;
}) {
  const form = useForm<ClientInput>({
    resolver: zodResolver(clientInputSchema, undefined, { raw: true }),
    defaultValues: formDefaults(client),
  });

  const { result, submit } = useRecordedAction(form, (values) =>
    client?.id ? updateClientAction({ ...values, id: client.id }) : createClientAction(values),
  );
  const { errors, isSubmitting } = form.formState;

  const createdId =
    result?.status === "ok" && typeof result.data?.id === "string"
      ? result.data.id
      : null;
  useEffect(() => {
    if (createdId) {
      onCreated?.(createdId);
    }
  }, [createdId, onCreated]);

  useEffect(() => {
    form.reset(formDefaults(client));
  }, [client, form]);

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" noValidate>
      <Field label="Nom du client" htmlFor="client-name" error={errors.name?.message}>
        <input id="client-name" className={inputClass} autoComplete="off" {...form.register("name")} />
      </Field>

      <Field
        label="Contact"
        htmlFor="client-contact"
        error={errors.contactName?.message}
        hint="Facultatif."
      >
        <input
          id="client-contact"
          className={inputClass}
          autoComplete="off"
          {...form.register("contactName")}
        />
      </Field>

      <Field label="E-mail" htmlFor="client-email" error={errors.email?.message} hint="Facultatif.">
        <input
          id="client-email"
          type="email"
          className={inputClass}
          autoComplete="off"
          {...form.register("email")}
        />
      </Field>

      <Field
        label="SIREN / Identifiant"
        htmlFor="client-legal-id"
        error={errors.legalId?.message}
        hint="Imprimé sur le devis. Facultatif."
      >
        <input
          id="client-legal-id"
          className={inputClass}
          autoComplete="off"
          {...form.register("legalId")}
        />
      </Field>

      <Field
        label="Adresse"
        htmlFor="client-address-1"
        error={errors.addressLine1?.message}
        hint="Facultatif."
      >
        <input
          id="client-address-1"
          className={inputClass}
          autoComplete="off"
          {...form.register("addressLine1")}
        />
      </Field>

      <Field
        label="Complément d'adresse"
        htmlFor="client-address-2"
        error={errors.addressLine2?.message}
        hint="Facultatif."
      >
        <input
          id="client-address-2"
          className={inputClass}
          autoComplete="off"
          {...form.register("addressLine2")}
        />
      </Field>

      <Field
        label="Code postal"
        htmlFor="client-postal-code"
        error={errors.postalCode?.message}
        hint="Facultatif."
      >
        <input
          id="client-postal-code"
          className={inputClass}
          autoComplete="off"
          {...form.register("postalCode")}
        />
      </Field>

      <Field label="Ville" htmlFor="client-city" error={errors.city?.message} hint="Facultatif.">
        <input
          id="client-city"
          className={inputClass}
          autoComplete="off"
          {...form.register("city")}
        />
      </Field>

      <Field label="Pays" htmlFor="client-country" error={errors.country?.message}>
        <input
          id="client-country"
          className={inputClass}
          autoComplete="off"
          {...form.register("country")}
        />
      </Field>

      <Field
        label="N° de TVA"
        htmlFor="client-vat"
        error={errors.vatNumber?.message}
        hint="Facultatif."
      >
        <input
          id="client-vat"
          className={inputClass}
          autoComplete="off"
          {...form.register("vatNumber")}
        />
      </Field>

      <Field label="Notes" htmlFor="client-notes" error={errors.notes?.message} hint="Facultatif.">
        <input
          id="client-notes"
          className={inputClass}
          autoComplete="off"
          {...form.register("notes")}
        />
      </Field>

      <div className="sm:col-span-2">
        <SubmitButton label={client?.id ? "Enregistrer le client" : "Ajouter le client"} pending={isSubmitting} />
      </div>

      <div className="sm:col-span-2">
        <FormFeedback result={result} successMessage={client?.id ? "Client mis à jour." : "Client ajouté."} />
      </div>
    </form>
  );
}
