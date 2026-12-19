"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ActionResult } from "@/lib/actions";

/**
 * Shared decision controls for recommendation kinds (M17-01 / M17-02).
 *
 * Each button calls the kind's own Server Action with plain input; the action is the
 * guard (recomputes the proposal, refuses stale or forged input). A success refreshes
 * the server component, which moves the proposal out of the open list.
 */
export type RecommendationButton = {
  key: string;
  label: string;
  primary?: boolean;
  action: (input: unknown) => Promise<ActionResult>;
  input: unknown;
};

export function RecommendationControls({
  actions,
}: {
  actions: RecommendationButton[];
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function run(button: RecommendationButton): void {
    setError(null);
    startTransition(async () => {
      const outcome = await button.action(button.input);
      if (outcome.status !== "ok") {
        setError(outcome.message);
        return;
      }
      router.refresh();
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {actions.map((button) => (
        <button
          key={button.key}
          type="button"
          disabled={pending}
          onClick={() => run(button)}
          className={
            button.primary
              ? "rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
              : "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          }
        >
          {button.label}
        </button>
      ))}
      {error ? (
        <span className="text-xs text-rose-700 dark:text-rose-400" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/** Undo control for one accepted recommendation; refuses stale state server-side. */
export function RecommendationUndoButton({
  label = "Annuler l'acceptation",
  action,
  input,
}: {
  label?: string;
  action: (input: unknown) => Promise<ActionResult>;
  input: unknown;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function undo(): void {
    setError(null);
    startTransition(async () => {
      const outcome = await action(input);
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
        onClick={undo}
        className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        {label}
      </button>
      {error ? (
        <span className="text-xs text-rose-700 dark:text-rose-400" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
