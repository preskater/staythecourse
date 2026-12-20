"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Notice, inputClass, submitClass } from "@/components/ui";
import { recordUnbilledDecisionAction } from "../unbilled-actions";

/**
 * Link / dismiss / draft controls for one finding. Each action appends a decision;
 * the server re-validates everything (project, month, invoice of the same project,
 * mandatory dismissal reason). A draft never creates an invoice or a quote.
 */
export function FindingActions({
  projectId,
  periodMonth,
  invoices,
}: {
  projectId: string;
  periodMonth: string;
  /** Manual invoices of the project, plain labels formatted server-side. */
  invoices: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [invoiceId, setInvoiceId] = useState(invoices[0]?.id ?? "");
  const [reason, setReason] = useState("");

  function run(payload: Record<string, unknown>, onSuccess?: () => void): void {
    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const outcome = await recordUnbilledDecisionAction(payload);
      if (outcome.status !== "ok") {
        setError(outcome.message);
        return;
      }
      setSuccess(outcome.message ?? "Décision enregistrée.");
      onSuccess?.();
      router.refresh();
    });
  }

  const buttonClass =
    "rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800";

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        {invoices.length > 0 ? (
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">Rattacher une facture existante du projet</span>
              <select
                className={inputClass}
                value={invoiceId}
                onChange={(event) => setInvoiceId(event.target.value)}
                disabled={pending}
              >
                {invoices.map((invoice) => (
                  <option key={invoice.id} value={invoice.id}>
                    {invoice.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={pending || invoiceId === ""}
              onClick={() =>
                run({ action: "LINK_INVOICE", projectId, periodMonth, invoiceId })
              }
              className={buttonClass}
            >
              Rattacher cette facture
            </button>
          </div>
        ) : (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Aucune facture manuelle pour ce projet.{" "}
            <Link href="/micro-business/revenue" className="underline">
              En créer une dans Revenus
            </Link>
            , puis revenir la rattacher ici.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              run({ action: "DRAFT_BILLING", projectId, periodMonth })
            }
            className={buttonClass}
          >
            Enregistrer un brouillon d&apos;action de facturation
          </button>
          <span className="text-xs text-zinc-500 dark:text-zinc-400">
            Aucune facture ni devis n&apos;est créé : seule une suggestion datée est enregistrée.
          </span>
        </div>
      </div>

      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (reason.trim() === "") {
            setError("La justification est requise pour écarter cette période.");
            return;
          }
          run(
            { action: "DISMISS", projectId, periodMonth, reason },
            () => setReason(""),
          );
        }}
      >
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Écarter avec une justification obligatoire</span>
          <textarea
            rows={2}
            className={inputClass}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            disabled={pending}
          />
        </label>
        <div>
          <button type="submit" disabled={pending} className={submitClass}>
            Écarter cette période
          </button>
        </div>
      </form>

      {error ? <Notice tone="error">{error}</Notice> : null}
      {success ? <Notice tone="info">{success}</Notice> : null}
    </div>
  );
}
