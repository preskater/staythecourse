"use client";

import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Field,
  Notice,
  inputClass,
  submitClass,
} from "@/components/ui";
import type { ActionResult } from "@/lib/actions";
import {
  ACCOUNT_TYPES,
  ACCOUNT_TYPE_LABELS,
  type AccountType,
} from "@/modules/budget/domain";
import { mapBankAccountAction } from "../bank-actions";

type InternalAccount = { id: string; name: string; currency: string };

/**
 * Links one external bank account to an existing internal account, or creates one.
 *
 * The server re-reads the external account from finAPI and validates the currency and
 * the archived state again; this form's checks are only a comfort.
 */
export function BankAccountMapping({
  connectionId,
  externalAccountId,
  maskedIban,
  currency,
  suggestedType,
  accounts,
}: {
  connectionId: string;
  externalAccountId: string;
  maskedIban: string;
  currency: string;
  suggestedType: AccountType;
  accounts: InternalAccount[];
}) {
  const id = useId();
  const router = useRouter();
  const [mode, setMode] = useState<"existing" | "new">(
    accounts.some((account) => account.currency === currency)
      ? "existing"
      : "new",
  );
  const [accountId, setAccountId] = useState(
    accounts.find((account) => account.currency === currency)?.id ?? "",
  );
  const [name, setName] = useState("");
  const [type, setType] = useState<AccountType>(suggestedType);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  const fieldErrors = result?.status === "invalid" ? result.fieldErrors : {};
  const selected = accounts.find((account) => account.id === accountId);
  const currencyMismatch =
    mode === "existing" &&
    selected !== undefined &&
    selected.currency !== currency;

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setResult(null);

    const values =
      mode === "existing"
        ? {
            mode,
            connectionId,
            externalAccountId,
            accountId,
          }
        : {
            mode,
            connectionId,
            externalAccountId,
            name,
            type,
          };

    startTransition(async () => {
      const outcome = await mapBankAccountAction(values);
      setResult(outcome);

      if (outcome.status === "ok") {
        router.refresh();
      }
    });
  }

  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-md border border-zinc-200 p-3 dark:border-zinc-800"
      noValidate
    >
      <div>
        <p className="text-sm font-medium">
          Compte bancaire {maskedIban}{" "}
          <span className="text-zinc-500 dark:text-zinc-400">({currency})</span>
        </p>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          Aucune conversion : le compte interne doit être dans la même devise.
        </p>
      </div>

      <fieldset className="flex flex-wrap gap-4 text-sm">
        <legend className="sr-only">Mode de liaison</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`mode-${id}`}
            checked={mode === "existing"}
            onChange={() => setMode("existing")}
          />
          Lier à un compte existant
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`mode-${id}`}
            checked={mode === "new"}
            onChange={() => setMode("new")}
          />
          Créer un compte
        </label>
      </fieldset>

      {mode === "existing" ? (
        <Field
          label="Compte interne"
          htmlFor={`account-${id}`}
          error={fieldErrors.accountId?.[0]}
          hint={
            currencyMismatch
              ? `La devise du compte choisi (${selected?.currency}) diffère de ${currency} : la liaison sera refusée.`
              : "Seuls les comptes actifs sont proposés."
          }
        >
          <select
            id={`account-${id}`}
            className={inputClass}
            value={accountId}
            onChange={(event) => setAccountId(event.target.value)}
          >
            <option value="">Choisir un compte…</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} ({account.currency})
              </option>
            ))}
          </select>
        </Field>
      ) : (
        <>
          <Field
            label="Nom du compte"
            htmlFor={`name-${id}`}
            error={fieldErrors.name?.[0]}
          >
            <input
              id={`name-${id}`}
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              maxLength={120}
            />
          </Field>
          <Field label="Type" htmlFor={`type-${id}`}>
            <select
              id={`type-${id}`}
              className={inputClass}
              value={type}
              onChange={(event) => setType(event.target.value as AccountType)}
            >
              {ACCOUNT_TYPES.map((accountType) => (
                <option key={accountType} value={accountType}>
                  {ACCOUNT_TYPE_LABELS[accountType]}
                </option>
              ))}
            </select>
          </Field>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Devise du nouveau compte : {currency}. Aucune conversion.
          </p>
        </>
      )}

      {result ? (
        <Notice tone={result.status === "ok" ? "info" : "error"}>
          {result.message}
        </Notice>
      ) : null}

      <div>
        <button
          type="submit"
          className={submitClass}
          disabled={
            pending ||
            (mode === "existing" ? accountId === "" : name.trim() === "")
          }
        >
          {pending
            ? "Enregistrement..."
            : mode === "existing"
              ? "Lier un compte"
              : "Créer et lier"}
        </button>
      </div>
    </form>
  );
}
