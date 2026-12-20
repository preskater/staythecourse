"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { FormFeedback, SubmitButton, useRecordedAction } from "@/components/forms";
import { Field, Notice, inputClass } from "@/components/ui";
import type { AccountSummary } from "@/modules/budget/domain";
import {
  WORKSPACE_TRANSFER_DIRECTION_LABELS,
  WORKSPACE_TRANSFER_FLOWS,
  WORKSPACE_TRANSFER_FLOW_LABELS,
  workspaceTransferDirection,
  workspaceTransferInputSchema,
  workspaceTransferSourceSide,
  type WorkspaceTransferInput,
} from "@/modules/budget/workspace-transfers";
import type { WorkspaceKind } from "@/modules/identity/workspace";
import { createWorkspaceTransferAction } from "./actions";

export type WorkspaceTransferPartner = {
  id: string;
  name: string;
  kind: WorkspaceKind;
  accounts: AccountSummary[];
};

/**
 * One typed transfer between a company workspace and a personal or family workspace.
 *
 * The two accounts live in their own workspaces; the server derives each account's
 * workspace from the account row and enforces the flow's direction. Compensation and
 * withdrawal go company → personal/family, contribution goes the other way, and a
 * reimbursement names its direction explicitly. Currencies must match (no conversion).
 */
export function WorkspaceTransferForm({
  active,
  partners,
  today,
}: {
  active: { name: string; kind: WorkspaceKind; accounts: AccountSummary[] };
  partners: WorkspaceTransferPartner[];
  today: string;
}) {
  const activeIsCompany = active.kind === "COMPANY";
  const initialPartner = partners[0];
  const initialCompanyAccounts = activeIsCompany ? active.accounts : initialPartner.accounts;
  const initialPersonalAccounts = activeIsCompany ? initialPartner.accounts : active.accounts;

  const form = useForm<WorkspaceTransferInput>({
    resolver: zodResolver(workspaceTransferInputSchema, undefined, { raw: true }),
    defaultValues: {
      flow: "COMPENSATION",
      companyAccountId: initialCompanyAccounts[0]?.id ?? "",
      personalAccountId: initialPersonalAccounts[0]?.id ?? "",
      direction: "COMPANY_TO_PERSONAL",
      amount: "",
      operationDate: today,
      label: "",
      notes: "",
    },
  });
  const [partnerId, setPartnerId] = useState(initialPartner.id);

  const { result, submit } = useRecordedAction(
    form,
    async (values) => {
      const outcome = await createWorkspaceTransferAction(values);
      // The shared hook resets the fields to their initial partner; keep the selector
      // and the account options in sync with that reset.
      if (outcome.status === "ok") {
        setPartnerId(initialPartner.id);
      }
      return outcome;
    },
    { keepValues: false },
  );
  const { errors, isSubmitting } = form.formState;

  const partner = partners.find((candidate) => candidate.id === partnerId) ?? initialPartner;
  const companyAccounts = activeIsCompany ? active.accounts : partner.accounts;
  const personalAccounts = activeIsCompany ? partner.accounts : active.accounts;

  const flow = useWatch({ control: form.control, name: "flow" });
  const direction = useWatch({ control: form.control, name: "direction" });
  const companyAccountId = useWatch({ control: form.control, name: "companyAccountId" });
  const personalAccountId = useWatch({ control: form.control, name: "personalAccountId" });

  const companyAccount = companyAccounts.find((account) => account.id === companyAccountId);
  const personalAccount = personalAccounts.find((account) => account.id === personalAccountId);
  const crossCurrency =
    companyAccount !== undefined &&
    personalAccount !== undefined &&
    companyAccount.currency !== personalAccount.currency;

  const sourceSide = workspaceTransferSourceSide(flow, direction);
  const fixedDirectionLabel =
    WORKSPACE_TRANSFER_DIRECTION_LABELS[workspaceTransferDirection(flow, sourceSide)];

  function changePartner(nextId: string): void {
    const next = partners.find((candidate) => candidate.id === nextId);
    if (!next) return;

    setPartnerId(nextId);
    if (activeIsCompany) {
      form.setValue("personalAccountId", next.accounts[0]?.id ?? "");
    } else {
      form.setValue("companyAccountId", next.accounts[0]?.id ?? "");
    }
  }

  const partnerLabel = activeIsCompany
    ? "Espace personnel ou familial"
    : "Espace entreprise";

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" noValidate>
      <Field label="Type de flux" htmlFor="workspace-transfer-flow" error={errors.flow?.message}>
        <select id="workspace-transfer-flow" className={inputClass} {...form.register("flow")}>
          {WORKSPACE_TRANSFER_FLOWS.map((value) => (
            <option key={value} value={value}>
              {WORKSPACE_TRANSFER_FLOW_LABELS[value]}
            </option>
          ))}
        </select>
      </Field>

      <Field label={partnerLabel} htmlFor="workspace-transfer-partner">
        <select
          id="workspace-transfer-partner"
          className={inputClass}
          value={partner.id}
          onChange={(event) => changePartner(event.target.value)}
        >
          {partners.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.name}
            </option>
          ))}
        </select>
      </Field>

      {flow === "REIMBURSEMENT" ? (
        <Field
          label="Sens"
          htmlFor="workspace-transfer-direction"
          error={errors.direction?.message}
        >
          <select
            id="workspace-transfer-direction"
            className={inputClass}
            {...form.register("direction")}
          >
            <option value="COMPANY_TO_PERSONAL">
              {WORKSPACE_TRANSFER_DIRECTION_LABELS.COMPANY_TO_PERSONAL}
            </option>
            <option value="PERSONAL_TO_COMPANY">
              {WORKSPACE_TRANSFER_DIRECTION_LABELS.PERSONAL_TO_COMPANY}
            </option>
          </select>
        </Field>
      ) : (
        <p className="self-end pb-2 text-xs text-zinc-500 dark:text-zinc-400">
          Sens : {fixedDirectionLabel}
        </p>
      )}

      <Field
        label="Compte entreprise"
        htmlFor="workspace-transfer-company-account"
        error={errors.companyAccountId?.message}
      >
        <select
          id="workspace-transfer-company-account"
          className={inputClass}
          {...form.register("companyAccountId")}
        >
          {companyAccounts.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name} ({account.currency})
            </option>
          ))}
        </select>
      </Field>

      <Field
        label="Compte personnel ou familial"
        htmlFor="workspace-transfer-personal-account"
        error={errors.personalAccountId?.message}
      >
        <select
          id="workspace-transfer-personal-account"
          className={inputClass}
          {...form.register("personalAccountId")}
        >
          {personalAccounts.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name} ({account.currency})
            </option>
          ))}
        </select>
      </Field>

      <Field
        label="Montant"
        htmlFor="workspace-transfer-amount"
        error={errors.amount?.message}
        hint="Montant positif : le sens vient du type de flux."
      >
        <input
          id="workspace-transfer-amount"
          inputMode="decimal"
          placeholder="500,00"
          className={inputClass}
          {...form.register("amount")}
        />
      </Field>

      <Field
        label="Date de l'opération"
        htmlFor="workspace-transfer-date"
        error={errors.operationDate?.message}
      >
        <input
          id="workspace-transfer-date"
          type="date"
          className={inputClass}
          {...form.register("operationDate")}
        />
      </Field>

      <Field
        label="Libellé (optionnel)"
        htmlFor="workspace-transfer-label"
        error={errors.label?.message}
        hint="Vide : « Virement vers … » / « Virement depuis … »."
      >
        <input
          id="workspace-transfer-label"
          className={inputClass}
          {...form.register("label")}
        />
      </Field>

      <Field
        label="Notes (optionnel)"
        htmlFor="workspace-transfer-notes"
        error={errors.notes?.message}
      >
        <input
          id="workspace-transfer-notes"
          className={inputClass}
          {...form.register("notes")}
        />
      </Field>

      {crossCurrency ? (
        <div className="sm:col-span-2 lg:col-span-3">
          <Notice tone="warning">
            Les deux comptes n&apos;ont pas la même devise : un virement lié ne traverse pas
            les devises, aucune conversion n&apos;est faite.
          </Notice>
        </div>
      ) : null}

      <div className="sm:col-span-2 lg:col-span-3">
        <SubmitButton label="Enregistrer le virement" pending={isSubmitting} />
      </div>

      <div className="sm:col-span-2 lg:col-span-3">
        <FormFeedback
          result={result}
          successMessage="Virement entreprise ↔ personnel enregistré."
        />
      </div>
    </form>
  );
}
