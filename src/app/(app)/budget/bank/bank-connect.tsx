"use client";

import { useState, useTransition } from "react";
import { Notice, inputClass, submitClass } from "@/components/ui";
import {
  searchBanksAction,
  startBankConnectionAction,
} from "../bank-actions";

type BankOption = { externalId: string; name: string };

/**
 * Bank search and hosted-form start.
 *
 * Only the bank display name and finAPI identifier reach the browser; the client
 * token, the finAPI user credentials and the hosted-form URL stay server-side.
 */
export function BankConnect() {
  const [query, setQuery] = useState("");
  const [banks, setBanks] = useState<BankOption[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function search(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(null);

    startTransition(async () => {
      const result = await searchBanksAction(query);

      if (result.status === "error") {
        setBanks(null);
        setMessage(result.message);
        return;
      }

      setBanks(result.banks);
      if (result.banks.length === 0) {
        setMessage("Aucune banque ne correspond à cette recherche.");
      }
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <form onSubmit={search} className="flex flex-col gap-2 sm:flex-row">
        <label htmlFor="bank-search" className="sr-only">
          Nom de la banque
        </label>
        <input
          id="bank-search"
          className={inputClass}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Nom de la banque"
          autoComplete="off"
          maxLength={80}
        />
        <button
          type="submit"
          className={submitClass}
          disabled={pending || query.trim().length < 2}
        >
          {pending ? "Recherche..." : "Rechercher"}
        </button>
      </form>

      {message ? (
        <Notice tone={banks && banks.length > 0 ? "warning" : "error"}>
          {message}
        </Notice>
      ) : null}

      {banks && banks.length > 0 ? (
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {banks.map((bank) => (
            <li
              key={bank.externalId}
              className="flex flex-wrap items-center justify-between gap-2 py-2"
            >
              <span className="text-sm">{bank.name}</span>
              <form action={startBankConnectionAction}>
                <input type="hidden" name="bankId" value={bank.externalId} />
                <button type="submit" className={submitClass}>
                  Connecter
                </button>
              </form>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
