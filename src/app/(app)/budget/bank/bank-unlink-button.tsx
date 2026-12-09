"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Notice } from "@/components/ui";
import type { ActionResult } from "@/lib/actions";
import { unmapBankAccountAction } from "../bank-actions";

/** Removes the mapping only; the account and its imported transactions stay. */
export function BankUnlinkButton({ linkId }: { linkId: string }) {
  const router = useRouter();
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  function unlink(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setResult(null);

    startTransition(async () => {
      const outcome = await unmapBankAccountAction(linkId);
      setResult(outcome);

      if (outcome.status === "ok") {
        router.refresh();
      }
    });
  }

  return (
    <form onSubmit={unlink} className="flex flex-col gap-1">
      <button
        type="submit"
        className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
        disabled={pending}
      >
        {pending ? "..." : "Délier"}
      </button>
      {result && result.status !== "ok" ? (
        <Notice tone="error">{result.message}</Notice>
      ) : null}
    </form>
  );
}
