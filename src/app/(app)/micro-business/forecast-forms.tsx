"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { FormFeedback, SubmitButton, useRecordedAction } from "@/components/forms";
import { Field, inputClass } from "@/components/ui";
import type { ActionResult } from "@/lib/actions";
import { SUPPORTED_CURRENCIES } from "@/lib/money";
import {
  forecastRecordInputSchema,
  type ForecastRecordFormValues,
} from "@/modules/profitability/forecast";
import {
  saveProjectEstimateAction,
  saveProjectForecastOverrideAction,
  revokeProjectForecastOverrideAction,
} from "./forecast-actions";

type ProjectOption = { id: string; name: string; currency: string };

function RecordForm({
  action,
  projects,
  defaultDate,
  submitLabel,
  successMessage,
}: {
  action: (values: unknown) => Promise<ActionResult>;
  projects: ProjectOption[];
  defaultDate: string;
  submitLabel: string;
  successMessage: string;
}) {
  const form = useForm<ForecastRecordFormValues>({
    resolver: zodResolver(forecastRecordInputSchema, undefined, { raw: true }),
    defaultValues: {
      projectId: projects[0]?.id ?? "",
      currency: projects[0]?.currency ?? "EUR",
      amount: "",
      rationale: "",
      recordedOn: defaultDate,
    },
  });

  // A manual figure defaults to the selected project's reference currency; it stays
  // editable for a project that also carries costs in another currency.
  const selectedProjectId = form.watch("projectId");
  useEffect(() => {
    const project = projects.find((candidate) => candidate.id === selectedProjectId);
    if (project && form.getValues("currency") !== project.currency) {
      form.setValue("currency", project.currency);
    }
  }, [selectedProjectId, projects, form]);

  const { result, submit } = useRecordedAction(form, (values) => action(values));
  const { errors, isSubmitting } = form.formState;

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" noValidate>
      <Field label="Projet" htmlFor="forecast-project" error={errors.projectId?.message}>
        <select id="forecast-project" className={inputClass} {...form.register("projectId")}>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Devise" htmlFor="forecast-currency" error={errors.currency?.message}>
        <select id="forecast-currency" className={inputClass} {...form.register("currency")}>
          {SUPPORTED_CURRENCIES.map((currency) => (
            <option key={currency} value={currency}>
              {currency}
            </option>
          ))}
        </select>
      </Field>

      <Field
        label="Montant"
        htmlFor="forecast-amount"
        error={errors.amount?.message}
        hint="Dans la devise choisie, jamais converti."
      >
        <input
          id="forecast-amount"
          className={inputClass}
          inputMode="decimal"
          autoComplete="off"
          placeholder="1 200,00"
          {...form.register("amount")}
        />
      </Field>

      <Field
        label="Daté du"
        htmlFor="forecast-recorded-on"
        error={errors.recordedOn?.message}
        hint="La prévision n'utilise que les enregistrements datés au plus tard du jour d'arrêté."
      >
        <input
          id="forecast-recorded-on"
          type="date"
          className={inputClass}
          {...form.register("recordedOn")}
        />
      </Field>

      <div className="sm:col-span-2">
        <Field
          label="Justification"
          htmlFor="forecast-rationale"
          error={errors.rationale?.message}
          hint="Obligatoire : elle reste attachée au montant et à son auteur."
        >
          <textarea
            id="forecast-rationale"
            rows={2}
            className={inputClass}
            {...form.register("rationale")}
          />
        </Field>
      </div>

      <div className="sm:col-span-2">
        <SubmitButton label={submitLabel} pending={isSubmitting} />
      </div>

      <div className="sm:col-span-2">
        <FormFeedback result={result} successMessage={successMessage} />
      </div>
    </form>
  );
}

/** Records one manual remaining-work estimate for a project and currency. */
export function EstimateForm({
  projects,
  defaultDate,
}: {
  projects: ProjectOption[];
  defaultDate: string;
}) {
  return (
    <RecordForm
      action={saveProjectEstimateAction}
      projects={projects}
      defaultDate={defaultDate}
      submitLabel="Enregistrer l'estimé"
      successMessage="Estimé de reste à faire enregistré."
    />
  );
}

/** Records one manual override of a project's forecast-at-completion total. */
export function OverrideForm({
  projects,
  defaultDate,
}: {
  projects: ProjectOption[];
  defaultDate: string;
}) {
  return (
    <RecordForm
      action={saveProjectForecastOverrideAction}
      projects={projects}
      defaultDate={defaultDate}
      submitLabel="Enregistrer la surcharge"
      successMessage="Surcharge du coût final enregistrée."
    />
  );
}

/** Revokes one active override; the computed total takes effect again. */
export function RevokeOverrideButton({ overrideId }: { overrideId: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function revoke(): void {
    setError(null);
    startTransition(async () => {
      const outcome = await revokeProjectForecastOverrideAction({ id: overrideId });

      if (outcome.status === "ok") {
        router.refresh();
        return;
      }

      setError(outcome.message);
    });
  }

  return (
    <span className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={revoke}
        disabled={pending}
        className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        {pending ? "…" : "Retirer"}
      </button>
      {error ? (
        <span className="text-xs text-rose-700 dark:text-rose-400" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
