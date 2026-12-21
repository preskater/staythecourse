"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ActionResult } from "@/lib/actions";
import { linkLoanPaymentAction, unlinkLoanPaymentAction } from "../actions";

/**
 * Confirms one suggested transaction for a scheduled period (M21-03).
 *
 * Nothing is linked without this click: the server action re-reads the loan, the
 * transaction and the schedule inside the session's workspace before writing the
 * join row.
 */
export function LinkPaymentButton({
  loanId,
  transactionId,
  periodIndex,
}: {
  loanId: string;
  transactionId: string;
  periodIndex: number;
}) {
  const router = useRouter();
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  function link(): void {
    startTransition(async () => {
      const outcome = await linkLoanPaymentAction({ loanId, transactionId, periodIndex });
      setResult(outcome);

      if (outcome.status === "ok") {
        router.push(`/budget/loans/${encodeURIComponent(loanId)}`);
      }
    });
  }

  return (
    <span className="flex flex-col items-start gap-1">
      <button
        type="button"
        onClick={link}
        disabled={pending}
        className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        {pending ? "Rattachement..." : "Rattacher"}
      </button>
      {result && result.status !== "ok" ? (
        <span className="max-w-64 text-xs text-rose-700 dark:text-rose-400" role="alert">
          {result.message}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Detaches a linked payment from its loan: the join row is removed, the transaction
 * stays in the budget.
 */
export function UnlinkPaymentButton({
  loanId,
  paymentId,
}: {
  loanId: string;
  paymentId: string;
}) {
  const router = useRouter();
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  function unlink(): void {
    startTransition(async () => {
      const outcome = await unlinkLoanPaymentAction({ loanId, paymentId });
      setResult(outcome);

      if (outcome.status === "ok") {
        router.refresh();
      }
    });
  }

  return (
    <span className="flex flex-col items-start gap-1">
      <button
        type="button"
        onClick={unlink}
        disabled={pending}
        className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        {pending ? "Détachement..." : "Détacher"}
      </button>
      {result && result.status !== "ok" ? (
        <span className="max-w-64 text-xs text-rose-700 dark:text-rose-400" role="alert">
          {result.message}
        </span>
      ) : null}
    </span>
  );
}
