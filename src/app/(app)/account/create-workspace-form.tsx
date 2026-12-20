"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { FormFeedback, SubmitButton, useRecordedAction } from "@/components/forms";
import { Field, inputClass } from "@/components/ui";
import {
  CREATEABLE_WORKSPACE_KINDS,
  createWorkspaceSchema,
  WORKSPACE_KIND_LABELS,
  type CreateWorkspaceInput,
} from "@/modules/identity/workspace";
import { createWorkspaceAction } from "./workspace-actions";

/**
 * Creates a company or family workspace owned by the signed-in user. The new workspace
 * becomes the active one, so its navigation and modules are visible right away.
 */
export function CreateWorkspaceForm() {
  const form = useForm<CreateWorkspaceInput>({
    resolver: zodResolver(createWorkspaceSchema),
    defaultValues: { name: "", kind: "COMPANY" },
  });
  const { result, submit } = useRecordedAction(form, createWorkspaceAction);
  const { errors, isSubmitting } = form.formState;

  return (
    <form onSubmit={submit} className="grid max-w-xl gap-3 sm:grid-cols-[1fr_12rem_auto] sm:items-end" noValidate>
      <Field label="Nom de l'espace" htmlFor="workspace-name" error={errors.name?.message}>
        <input
          id="workspace-name"
          className={inputClass}
          {...form.register("name")}
        />
      </Field>

      <Field label="Type" htmlFor="workspace-kind" error={errors.kind?.message}>
        <select id="workspace-kind" className={inputClass} {...form.register("kind")}>
          {CREATEABLE_WORKSPACE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {WORKSPACE_KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </Field>

      <div>
        <SubmitButton label="Créer l'espace" pending={isSubmitting} />
      </div>

      <div className="sm:col-span-3">
        <FormFeedback result={result} successMessage="Espace créé." />
      </div>
    </form>
  );
}
