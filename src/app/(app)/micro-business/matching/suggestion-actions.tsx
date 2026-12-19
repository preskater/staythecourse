"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ActionResult } from "@/lib/actions";
import { confirmBillingSuggestionAction, dismissBillingSuggestionAction } from "../matching-actions";

/**
 * Confirm / dismiss controls for one suggested project. The server action recomputes
 * the suggestion and refuses a stale or forged one; a success refreshes the page.
 */
export function SuggestionActions({
  invoiceId,
  projectId,
  projectName,
}: {
  invoiceId: string;
  projectId: string;
  projectName: string;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function run(action: () => Promise<ActionResult>): void {
    setError(null);
    startTransition(async () => {
      const outcome = await action();
      if (outcome.status !== "ok") {
        setError(outcome.message);
        return;
      }
      router.refresh();
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending}
        aria-label={`Confirmer ${projectName}`}
        onClick={() => run(() => confirmBillingSuggestionAction({ invoiceId, projectId }))}
        className="rounded-md bg-zinc-900 px-2 py-1 text-xs font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
      >
        Confirmer
      </button>
      <button
        type="button"
        disabled={pending}
        aria-label={`Écarter ${projectName}`}
        onClick={() => run(() => dismissBillingSuggestionAction({ invoiceId, projectId }))}
        className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        Écarter
      </button>
      {error ? (
        <span className="w-full text-xs text-rose-700 dark:text-rose-400" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
