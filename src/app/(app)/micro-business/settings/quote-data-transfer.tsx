"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Notice } from "@/components/ui";

const MAX_FILE = 5_000_000;

type Feedback = { tone: "info" | "error"; text: string };

/**
 * JSON backup of the quote data: one download, one additive import.
 *
 * The import never deletes: clients are matched by name, quotes by number, and an
 * existing quote number is skipped. The endpoint re-checks the role and the body size;
 * this form only gives an early, readable refusal.
 */
export function QuoteDataTransfer({
  canExport,
  canManage,
}: {
  canExport: boolean;
  canManage: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  async function importFile(file: File | undefined): Promise<void> {
    setFeedback(null);
    if (!file) {
      return;
    }
    if (file.size > MAX_FILE) {
      setFeedback({ tone: "error", text: "Le fichier dépasse 5 Mo." });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(await file.text());
    } catch {
      setFeedback({ tone: "error", text: "Le fichier n'est pas un JSON valide." });
      return;
    }

    setPending(true);
    try {
      const response = await fetch("/api/quotes/data", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await response.json().catch(() => null)) as
        | {
            clientsCreated?: number;
            clientsUpdated?: number;
            quotesCreated?: number;
            quotesSkipped?: number;
            message?: string;
          }
        | null;

      if (!response.ok) {
        setFeedback({
          tone: "error",
          text: body?.message ?? "Import impossible : rien n'a été modifié.",
        });
        return;
      }

      setFeedback({
        tone: "info",
        text: `Import terminé : ${body?.quotesCreated ?? 0} devis créés, ${
          body?.quotesSkipped ?? 0
        } ignorés, ${body?.clientsCreated ?? 0} clients créés, ${
          body?.clientsUpdated ?? 0
        } mis à jour.`,
      });
      router.refresh();
    } catch {
      setFeedback({ tone: "error", text: "Import impossible : le serveur n'a pas répondu." });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {canExport ? (
        <p>
          <a href="/api/quotes/data" download className="text-sm underline">
            Exporter les devis, les clients et l&apos;émetteur (JSON)
          </a>
        </p>
      ) : null}

      {canManage ? (
        <div className="flex flex-col gap-2">
          <label htmlFor="quote-import" className="text-sm font-medium">
            Importer une sauvegarde JSON
          </label>
          <input
            id="quote-import"
            type="file"
            accept="application/json,.json"
            disabled={pending}
            className="text-sm"
            onChange={(event) => {
              void importFile(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            L&apos;import ajoute les clients et les devis absents. Un numéro de devis
            déjà présent est ignoré, jamais écrasé. Les paramètres de l&apos;émetteur
            sont remplacés par ceux du fichier.
          </p>
        </div>
      ) : (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Seuls le propriétaire et les administrateurs peuvent importer une sauvegarde.
        </p>
      )}

      {feedback ? <Notice tone={feedback.tone}>{feedback.text}</Notice> : null}
    </div>
  );
}
