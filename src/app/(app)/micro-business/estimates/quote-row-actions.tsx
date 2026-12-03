"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { deleteQuoteAction, duplicateQuoteAction } from "../quote-actions";

/**
 * Row actions of the quote list. Duplicate navigates to the new draft; delete asks for
 * a second click and names the quote, so a row in a long table is never ambiguous.
 */
export function QuoteRowActions({
  quoteId,
  number,
  canManage,
  canExport,
}: {
  quoteId: string;
  number: string;
  canManage: boolean;
  canExport: boolean;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function duplicate(): void {
    setError(null);
    startTransition(async () => {
      const outcome = await duplicateQuoteAction({ id: quoteId });
      if (outcome.status === "ok" && typeof outcome.data?.id === "string") {
        router.push(`/micro-business/estimates/${outcome.data.id}`);
        return;
      }
      setError(outcome.status === "ok" ? null : outcome.message);
    });
  }

  function remove(): void {
    setError(null);
    startTransition(async () => {
      const outcome = await deleteQuoteAction({ id: quoteId });
      if (outcome.status === "ok") {
        setConfirming(false);
        router.refresh();
        return;
      }
      setError(outcome.message);
    });
  }

  return (
    <span className="flex flex-col items-start gap-1">
      <span className="flex flex-wrap items-start gap-2">
        <Link
          href={`/micro-business/estimates/${quoteId}`}
          className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
        >
          {canManage ? "Modifier" : "Consulter"}
        </Link>

        {canExport ? (
          <a
            href={`/api/quotes/${quoteId}/pdf`}
            className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            PDF
          </a>
        ) : null}

        {canManage ? (
          <>
            <button
              type="button"
              onClick={duplicate}
              disabled={pending}
              className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              Dupliquer
            </button>

            {confirming ? (
              <span className="flex items-center gap-1">
                <span className="text-xs">Supprimer {number} ?</span>
                <button
                  type="button"
                  onClick={remove}
                  disabled={pending}
                  className="rounded-md bg-rose-700 px-2 py-1 text-xs font-medium text-white disabled:opacity-60"
                >
                  {pending ? "Suppression..." : "Confirmer"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(false)}
                  disabled={pending}
                  className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  Annuler
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setConfirming(true);
                }}
                className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                Supprimer
              </button>
            )}
          </>
        ) : null}
      </span>

      {error ? (
        <span className="max-w-64 text-xs text-rose-700 dark:text-rose-400" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
