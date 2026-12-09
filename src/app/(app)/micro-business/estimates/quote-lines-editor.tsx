"use client";

import { useRef } from "react";
import { useFieldArray, useWatch, type FieldErrors, type UseFormReturn } from "react-hook-form";
import { Field, inputClass } from "@/components/ui";
import {
  QUOTE_DISCOUNT_KINDS,
  QUOTE_DISCOUNT_LABELS,
  QUOTE_UNITS,
  QUOTE_UNIT_LABELS,
  QUOTE_VAT_RATES,
  emptyQuoteLine,
  formatCents,
  previewLineCents,
  type QuoteFormValues,
} from "@/modules/micro-business/quotes";

type LineErrors = FieldErrors<QuoteFormValues>["lines"];

function vatLabel(rate: string): string {
  return rate === "0" ? "Aucune" : `${rate.replace(".", ",")} %`;
}

/**
 * The quote lines: one card per product, with its bullet list, quantity, unit, price,
 * VAT and optional discount. Reordering works with drag and drop and with the two
 * buttons on each card, so it stays usable from the keyboard.
 */
export function QuoteLinesEditor({ form }: { form: UseFormReturn<QuoteFormValues> }) {
  const { fields, append, remove, move } = useFieldArray({
    control: form.control,
    name: "lines",
  });
  const dragged = useRef<number | null>(null);
  const errors = form.formState.errors as LineErrors;
  const lines = useWatch({ control: form.control, name: "lines" }) ?? [];

  return (
    <div className="flex flex-col gap-3">
      {fields.map((field, index) => {
        const line = lines[index] ?? emptyQuoteLine();
        const lineErrors = (errors?.[index] ?? {}) as Record<
          string,
          { message?: string } | undefined
        >;
        const cents = previewLineCents(line);
        const unit = line.unit;
        const discountKind = line.discountKind ?? "NONE";

        return (
          <div
            key={field.id}
            onDragOver={(event) => event.preventDefault()}
            onDrop={() => {
              if (dragged.current !== null && dragged.current !== index) {
                move(dragged.current, index);
              }
              dragged.current = null;
            }}
            className="rounded-md border border-zinc-200 p-3 dark:border-zinc-800"
          >
            <div
              className="mb-2 flex cursor-grab items-center justify-between gap-2"
              draggable
              onDragStart={() => {
                dragged.current = index;
              }}
            >
              <span className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                Ligne {index + 1}
                <span className="ml-2 font-normal normal-case tracking-normal text-zinc-400">
                  {cents === null ? "—" : formatCents(cents)}
                </span>
              </span>
              <span className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => move(index, index - 1)}
                  disabled={index === 0}
                  aria-label={`Monter la ligne ${index + 1}`}
                  className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  ↑
                </button>
                <button
                  type="button"
                  onClick={() => move(index, index + 1)}
                  disabled={index === fields.length - 1}
                  aria-label={`Descendre la ligne ${index + 1}`}
                  className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  ↓
                </button>
                <button
                  type="button"
                  onClick={() => remove(index)}
                  disabled={fields.length === 1}
                  aria-label={`Supprimer la ligne ${index + 1}`}
                  className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  Supprimer
                </button>
              </span>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <Field
                  label="Produit"
                  htmlFor={`line-${index}-name`}
                  error={lineErrors.name?.message}
                >
                  <input
                    id={`line-${index}-name`}
                    className={inputClass}
                    autoComplete="off"
                    {...form.register(`lines.${index}.name`)}
                  />
                </Field>
              </div>

              <div className="sm:col-span-2">
                <Field
                  label="Description (une puce par ligne)"
                  htmlFor={`line-${index}-description`}
                  error={lineErrors.description?.message}
                  hint="Chaque ligne devient une puce sous le produit."
                >
                  <textarea
                    id={`line-${index}-description`}
                    className={`${inputClass} min-h-24 font-mono`}
                    rows={4}
                    {...form.register(`lines.${index}.description`)}
                  />
                </Field>
              </div>

              <Field
                label="Quantité"
                htmlFor={`line-${index}-quantity`}
                error={lineErrors.quantity?.message}
              >
                <input
                  id={`line-${index}-quantity`}
                  inputMode="decimal"
                  className={inputClass}
                  {...form.register(`lines.${index}.quantity`)}
                />
              </Field>

              <Field
                label="Unité"
                htmlFor={`line-${index}-unit`}
                error={lineErrors.unit?.message}
              >
                <select
                  id={`line-${index}-unit`}
                  className={inputClass}
                  {...form.register(`lines.${index}.unit`)}
                >
                  {QUOTE_UNITS.map((value) => (
                    <option key={value} value={value}>
                      {value === "CUSTOM" ? "Autre…" : QUOTE_UNIT_LABELS[value]}
                    </option>
                  ))}
                </select>
              </Field>

              {unit === "CUSTOM" ? (
                <Field
                  label="Unité personnalisée"
                  htmlFor={`line-${index}-custom-unit`}
                  error={lineErrors.customUnit?.message}
                >
                  <input
                    id={`line-${index}-custom-unit`}
                    className={inputClass}
                    autoComplete="off"
                    {...form.register(`lines.${index}.customUnit`)}
                  />
                </Field>
              ) : null}

              <Field
                label="Prix unitaire HT"
                htmlFor={`line-${index}-price`}
                error={lineErrors.unitPriceHT?.message}
              >
                <input
                  id={`line-${index}-price`}
                  inputMode="decimal"
                  className={inputClass}
                  {...form.register(`lines.${index}.unitPriceHT`)}
                />
              </Field>

              <Field
                label="TVA"
                htmlFor={`line-${index}-vat`}
                error={lineErrors.vatRate?.message}
              >
                <select
                  id={`line-${index}-vat`}
                  className={inputClass}
                  {...form.register(`lines.${index}.vatRate`)}
                >
                  {QUOTE_VAT_RATES.map((rate) => (
                    <option key={rate} value={rate}>
                      {vatLabel(rate)}
                    </option>
                  ))}
                </select>
              </Field>

              <Field
                label="Remise"
                htmlFor={`line-${index}-discount-kind`}
                error={lineErrors.discountKind?.message}
              >
                <select
                  id={`line-${index}-discount-kind`}
                  className={inputClass}
                  {...form.register(`lines.${index}.discountKind`)}
                >
                  {QUOTE_DISCOUNT_KINDS.map((value) => (
                    <option key={value} value={value}>
                      {QUOTE_DISCOUNT_LABELS[value]}
                    </option>
                  ))}
                </select>
              </Field>

              {discountKind !== "NONE" ? (
                <Field
                  label={discountKind === "PERCENT" ? "Remise (%)" : "Remise (€)"}
                  htmlFor={`line-${index}-discount-value`}
                  error={lineErrors.discountValue?.message}
                >
                  <input
                    id={`line-${index}-discount-value`}
                    inputMode="decimal"
                    className={inputClass}
                    {...form.register(`lines.${index}.discountValue`)}
                  />
                </Field>
              ) : null}
            </div>
          </div>
        );
      })}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => append(emptyQuoteLine())}
          className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
        >
          Ajouter une ligne
        </button>
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          {fields.length} ligne{fields.length > 1 ? "s" : ""} · total HT provisoire{" "}
          {formatCents(
            lines.reduce((sum, line) => sum + (previewLineCents(line) ?? 0), 0),
          )}
        </span>
      </div>
    </div>
  );
}
