"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ChangeEvent } from "react";
import { useForm, useWatch, type Path } from "react-hook-form";
import { FormFeedback } from "@/components/forms";
import { Card, Field, inputClass, Notice, submitClass } from "@/components/ui";
import type { ActionResult } from "@/lib/actions";
import {
  QUOTE_PAYMENT_METHODS,
  QUOTE_PAYMENT_METHOD_LABELS,
  QUOTE_SALE_TYPES,
  QUOTE_SALE_TYPE_LABELS,
  QUOTE_STATUSES,
  QUOTE_STATUS_LABELS,
  VAT_MENTION_PRESETS,
  VAT_ZERO_MENTION,
  addMonthsClamped,
  clientOptionSnapshot,
  counterAdvanceFor,
  paymentAccountSnapshotOf,
  previewQuoteDocumentData,
  quoteInputSchema,
  type ClientSnapshot,
  type PaymentAccountOption,
  type QuoteClientOption,
  type QuoteFormValues,
  type QuoteNumbering,
  type SellerSnapshot,
} from "@/modules/micro-business/quotes";
import { parseDateOnly, toDateOnlyString } from "@/lib/dates";
import { autosaveQuoteAction, duplicateQuoteAction, saveQuoteAction } from "../quote-actions";
import { ClientPicker } from "./client-picker";
import { QuoteLinesEditor } from "./quote-lines-editor";
import { QuotePreview } from "./quote-preview";

const EMPTY_CLIENT: ClientSnapshot = {
  name: "Client",
  contactName: null,
  legalId: null,
  addressLine1: null,
  addressLine2: null,
  postalCode: null,
  city: null,
  country: "France",
  email: null,
  vatNumber: null,
};

type AutosaveState =
  | { kind: "saving" }
  | { kind: "saved"; at: Date }
  | { kind: "error" };

function issueYear(value: string): number {
  try {
    return parseDateOnly(value).getUTCFullYear();
  } catch {
    return new Date().getUTCFullYear();
  }
}

function timeLabel(value: Date): string {
  return new Intl.DateTimeFormat("fr-FR", { timeStyle: "short" }).format(value);
}

/**
 * The quote editor: the form on the left, the live A4 document on the right.
 *
 * The number field shows the next number but is sent empty while untouched, so the
 * server allocates it atomically. A manually typed number is used as-is; when it is
 * ahead of the counter, the editor offers to move the counter up. Autosave applies to
 * existing drafts only — a new quote is created by the explicit button.
 */
export function QuoteEditor({
  quoteId,
  initialValues,
  initialClientId,
  seller,
  clients,
  paymentAccounts,
  storedClientSnapshot,
  nextNumber,
  numbering,
  canExport,
}: {
  quoteId: string | null;
  initialValues: QuoteFormValues;
  initialClientId: string | null;
  seller: SellerSnapshot;
  clients: readonly QuoteClientOption[];
  paymentAccounts: readonly PaymentAccountOption[];
  storedClientSnapshot: ClientSnapshot | null;
  nextNumber: string;
  numbering: QuoteNumbering;
  canExport: boolean;
}) {
  const router = useRouter();
  const form = useForm<QuoteFormValues>({
    resolver: zodResolver(quoteInputSchema, undefined, { raw: true }),
    defaultValues: initialValues,
  });
  const values = useWatch({ control: form.control }) as QuoteFormValues;
  const errors = form.formState.errors;

  const [autoNumber, setAutoNumber] = useState(quoteId === null);
  const [bumpCounter, setBumpCounter] = useState(true);
  const [saveResult, setSaveResult] = useState<ActionResult | null>(null);
  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  const [autosave, setAutosave] = useState<AutosaveState | null>(null);
  const [pending, startTransition] = useTransition();
  const initialKey = useRef(JSON.stringify(initialValues));

  const issueRegister = form.register("issueDate");
  const expiryRegister = form.register("expiryDate");
  const expiryTouched = useRef(quoteId !== null);

  const hasZeroVat = values.lines?.some((line) => line.vatRate === "0") ?? false;
  useEffect(() => {
    if (hasZeroVat && !form.getValues("specialMention")) {
      form.setValue("specialMention", VAT_ZERO_MENTION);
    }
  }, [hasZeroVat, form]);

  // Autosave only existing drafts. The serialised form values are the dependency so a
  // re-render caused by the indicator itself does not re-arm the timer.
  const formKey = JSON.stringify(values);
  useEffect(() => {
    if (!quoteId || formKey === initialKey.current || values.status !== "BROUILLON") {
      return;
    }

    const timer = setTimeout(async () => {
      setAutosave({ kind: "saving" });
      const current = form.getValues();
      const outcome = await autosaveQuoteAction({
        id: quoteId,
        ...current,
        number: autoNumber ? "" : current.number,
        bumpCounter,
      });
      setAutosave(outcome.status === "ok" ? { kind: "saved", at: new Date() } : { kind: "error" });
    }, 1500);

    return () => clearTimeout(timer);
    // `formKey` carries every field change; the captured values are re-read at save time.
  }, [formKey, quoteId, autoNumber, bumpCounter, form, values.status]);

  const selectedClient = clients.find((client) => client.id === values.clientId);
  const previewClient =
    quoteId !== null &&
    initialClientId !== null &&
    values.clientId === initialClientId &&
    storedClientSnapshot
      ? storedClientSnapshot
      : selectedClient
        ? clientOptionSnapshot(selectedClient)
        : (storedClientSnapshot ?? EMPTY_CLIENT);

  const selectedAccount = paymentAccounts.find(
    (account) => account.id === values.paymentAccountId,
  );
  const preview = previewQuoteDocumentData({
    form: values,
    numberFallback: nextNumber,
    seller,
    client: previewClient,
    paymentAccount: selectedAccount ? paymentAccountSnapshotOf(selectedAccount) : null,
  });

  const advance =
    !autoNumber && values.number
      ? counterAdvanceFor(numbering, values.number, issueYear(values.issueDate))
      : null;

  function onSubmit(raw: QuoteFormValues): void {
    setSaveResult(null);
    const payload = {
      id: quoteId ?? undefined,
      ...raw,
      number: autoNumber ? "" : raw.number,
      bumpCounter,
    };

    startTransition(async () => {
      const outcome = await saveQuoteAction(payload);
      setSaveResult(outcome);

      if (outcome.status === "invalid") {
        for (const [field, messages] of Object.entries(outcome.fieldErrors)) {
          form.setError(field as Path<QuoteFormValues>, {
            type: "server",
            message: messages.join(" "),
          });
        }
        return;
      }

      if (outcome.status === "ok") {
        const id = typeof outcome.data?.id === "string" ? outcome.data.id : quoteId;
        if (!quoteId && id) {
          router.replace(`/micro-business/estimates/${id}`);
          return;
        }
        router.refresh();
      }
    });
  }

  function duplicate(): void {
    if (!quoteId) {
      return;
    }

    setDuplicateError(null);
    startTransition(async () => {
      const outcome = await duplicateQuoteAction({ id: quoteId });
      if (outcome.status === "ok" && typeof outcome.data?.id === "string") {
        router.push(`/micro-business/estimates/${outcome.data.id}`);
        return;
      }
      setDuplicateError(outcome.status === "ok" ? null : outcome.message);
    });
  }

  function changeIssueDate(event: ChangeEvent<HTMLInputElement>): void {
    void issueRegister.onChange(event);
    if (expiryTouched.current) {
      return;
    }
    try {
      const issue = parseDateOnly(event.target.value);
      form.setValue("expiryDate", toDateOnlyString(addMonthsClamped(issue)));
    } catch {
      // An incomplete date is the browser's business until it is complete.
    }
  }

  function resetExpiryDate(): void {
    try {
      const issue = parseDateOnly(form.getValues("issueDate"));
      form.setValue("expiryDate", toDateOnlyString(addMonthsClamped(issue)));
      expiryTouched.current = false;
    } catch {
      // Same: wait for a complete issue date.
    }
  }

  // A `<form>` would nest the inline client-creation form rendered by the picker,
  // which browsers refuse (and React reports as a hydration error). The editor is a
  // plain container and the explicit button runs the same react-hook-form submit.
  return (
    <div className="grid gap-6 xl:grid-cols-2 xl:items-start">
      <div className="flex flex-col gap-4">
        <Card title="Document">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Numéro"
              htmlFor="quote-number"
              error={errors.number?.message}
              hint={
                autoNumber
                  ? "Proposé automatiquement ; modifiez-le pour le remplacer."
                  : "Numéro personnalisé, unique dans l'espace."
              }
            >
              <input
                id="quote-number"
                className={inputClass}
                autoComplete="off"
                {...form.register("number", {
                  onChange: () => setAutoNumber(false),
                })}
              />
            </Field>

            <Field
              label="Statut"
              htmlFor="quote-status"
              error={errors.status?.message}
            >
              <select id="quote-status" className={inputClass} {...form.register("status")}>
                {QUOTE_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {QUOTE_STATUS_LABELS[status]}
                  </option>
                ))}
              </select>
            </Field>

            <Field
              label="Date d'émission"
              htmlFor="quote-issue-date"
              error={errors.issueDate?.message}
            >
              <input
                id="quote-issue-date"
                type="date"
                className={inputClass}
                {...issueRegister}
                onChange={changeIssueDate}
              />
            </Field>

            <Field
              label="Date d'expiration"
              htmlFor="quote-expiry-date"
              error={errors.expiryDate?.message}
            >
              <div className="flex items-center gap-2">
                <input
                  id="quote-expiry-date"
                  type="date"
                  className={inputClass}
                  {...expiryRegister}
                  onChange={(event) => {
                    expiryTouched.current = true;
                    void expiryRegister.onChange(event);
                  }}
                />
                <button
                  type="button"
                  onClick={resetExpiryDate}
                  className="shrink-0 rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  title="Remettre à un mois après l'émission"
                >
                  +1 mois
                </button>
              </div>
            </Field>

            <Field
              label="Type de vente"
              htmlFor="quote-sale-type"
              error={errors.saleType?.message}
            >
              <select
                id="quote-sale-type"
                className={inputClass}
                {...form.register("saleType")}
              >
                {QUOTE_SALE_TYPES.map((saleType) => (
                  <option key={saleType} value={saleType}>
                    {QUOTE_SALE_TYPE_LABELS[saleType]}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          {advance !== null ? (
            <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={bumpCounter}
                  onChange={(event) => setBumpCounter(event.target.checked)}
                  className="mt-1"
                />
                <span>
                  Ce numéro dépasse le compteur actuel. Mettre à jour le compteur à{" "}
                  {advance} ?
                </span>
              </label>
            </div>
          ) : null}
        </Card>

        <Card title="Client">
          <ClientPicker
            clients={clients}
            value={values.clientId}
            onChange={(clientId) =>
              form.setValue("clientId", clientId, { shouldValidate: true })
            }
            onCreated={() => router.refresh()}
            error={errors.clientId?.message}
          />
        </Card>

        <Card
          title="Lignes du devis"
          description="Le total HT se calcule par ligne, puis la TVA. Une remise en pourcentage ou en montant s'applique avant la TVA."
        >
          <QuoteLinesEditor form={form} />
        </Card>

        <Card title="Mentions et conditions">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <Field
                label="Mention spéciale"
                htmlFor="quote-special-mention"
                error={errors.specialMention?.message}
                hint="Préremplie pour une TVA à 0, modifiable librement."
              >
                <div className="flex flex-col gap-2">
                  <select
                    aria-label="Insérer une mention prédéfinie"
                    className={inputClass}
                    value=""
                    onChange={(event) => {
                      if (event.target.value) {
                        form.setValue("specialMention", event.target.value);
                      }
                    }}
                  >
                    <option value="">Insérer une mention…</option>
                    {VAT_MENTION_PRESETS.map((mention) => (
                      <option key={mention} value={mention}>
                        {mention}
                      </option>
                    ))}
                  </select>
                  <textarea
                    id="quote-special-mention"
                    className={`${inputClass} min-h-16`}
                    rows={3}
                    {...form.register("specialMention")}
                  />
                </div>
              </Field>
            </div>

            <div className="sm:col-span-2">
              <Field
                label="Pénalités de retard"
                htmlFor="quote-late-penalties"
                error={errors.latePenalties?.message}
              >
                <textarea
                  id="quote-late-penalties"
                  className={`${inputClass} min-h-16`}
                  rows={3}
                  {...form.register("latePenalties")}
                />
              </Field>
            </div>

            <Field
              label="Indemnité de recouvrement"
              htmlFor="quote-recovery-fee"
              error={errors.recoveryFee?.message}
            >
              <input
                id="quote-recovery-fee"
                inputMode="decimal"
                className={inputClass}
                {...form.register("recoveryFee")}
              />
            </Field>

            <Field
              label="Escompte"
              htmlFor="quote-discount-text"
              error={errors.discountText?.message}
            >
              <input
                id="quote-discount-text"
                className={inputClass}
                autoComplete="off"
                {...form.register("discountText")}
              />
            </Field>
          </div>
        </Card>

        <Card
          title="Paiement"
          description="Le mode et le compte choisis sont imprimés dans le bloc « Paiement » du devis."
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Mode de paiement"
              htmlFor="quote-payment-method"
              error={errors.paymentMethod?.message}
            >
              <select
                id="quote-payment-method"
                className={inputClass}
                {...form.register("paymentMethod")}
              >
                {QUOTE_PAYMENT_METHODS.map((method) => (
                  <option key={method} value={method}>
                    {QUOTE_PAYMENT_METHOD_LABELS[method]}
                  </option>
                ))}
              </select>
            </Field>

            <Field
              label="Compte bancaire"
              htmlFor="quote-payment-account"
              error={errors.paymentAccountId?.message}
              hint="Les comptes se gèrent dans les paramètres du module."
            >
              <select
                id="quote-payment-account"
                className={inputClass}
                {...form.register("paymentAccountId")}
              >
                <option value="">Aucun compte (pas de RIB imprimé)</option>
                {paymentAccounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.label}
                    {account.iban ? ` — ${account.iban}` : ""}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </Card>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void form.handleSubmit(onSubmit)()}
            disabled={pending || form.formState.isSubmitting}
            className={submitClass}
          >
            {pending || form.formState.isSubmitting
              ? "Enregistrement..."
              : quoteId
                ? "Enregistrer"
                : "Créer le devis"}
          </button>

          {quoteId && canExport ? (
            <a
              href={`/api/quotes/${quoteId}/pdf`}
              className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              Télécharger le PDF
            </a>
          ) : null}

          <button
            type="button"
            onClick={duplicate}
            disabled={!quoteId || pending}
            className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            Dupliquer
          </button>

          {autosave ? (
            <span className="text-xs text-zinc-500 dark:text-zinc-400" role="status">
              {autosave.kind === "saving"
                ? "Enregistrement automatique…"
                : autosave.kind === "saved"
                  ? `Brouillon enregistré à ${timeLabel(autosave.at)}`
                  : "Enregistrement automatique impossible : utilisez le bouton Enregistrer."}
            </span>
          ) : null}
        </div>

        {quoteId && values.status === "BROUILLON" ? (
          <Notice tone="info">
            Ce brouillon est aussi enregistré automatiquement après une seconde et demie
            d&apos;inactivité.
          </Notice>
        ) : null}

        <FormFeedback
          result={saveResult}
          successMessage={quoteId ? "Devis enregistré." : "Devis créé."}
        />
        {duplicateError ? <Notice tone="error">{duplicateError}</Notice> : null}
      </div>

      <div className="xl:sticky xl:top-4">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          Aperçu avant impression
        </p>
        <QuotePreview data={preview} />
      </div>
    </div>
  );
}
