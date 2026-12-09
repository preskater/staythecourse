"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ActionResult } from "@/lib/actions";
import type { Currency } from "@/lib/money";
import {
  applyRecommendationAction,
  dismissRecommendationAction,
} from "./recommendation-actions";

/**
 * Accept / dismiss controls for one recommendation.
 *
 * The action is the guard: it recomputes the proposal with the session and refuses a
 * stale or forged amount. A success refreshes the section, which hides the decided
 * recommendation.
 */
export function RecommendationControls({
  categoryId,
  currency,
  month,
  proposedAmount,
}: {
  categoryId: string;
  currency: Currency;
  month: string;
  /** Exact decimal string, as displayed. */
  proposedAmount: string;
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
        onClick={() =>
          run(() =>
            applyRecommendationAction({ categoryId, currency, month, proposedAmount }),
          )
        }
        className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
      >
        Accepter
      </button>
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          run(() => dismissRecommendationAction({ categoryId, currency, month }))
        }
        className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        Ignorer
      </button>
      {error ? (
        <span className="text-xs text-rose-700 dark:text-rose-400" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
