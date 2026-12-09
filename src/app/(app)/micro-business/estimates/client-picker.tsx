"use client";

import { Field, inputClass } from "@/components/ui";
import type { QuoteClientOption } from "@/modules/micro-business/quotes";
import { ClientForm } from "../client-form";

/**
 * The client of a quote, with inline creation.
 *
 * A newly created client is selected immediately; the parent refreshes the server page
 * so the next render carries its details for the preview. The select itself is
 * controlled by the editor's form state, not registered: the validation schema still
 * sees the value set by `setValue`.
 */
export function ClientPicker({
  clients,
  value,
  onChange,
  onCreated,
  error,
}: {
  clients: readonly QuoteClientOption[];
  value: string;
  onChange: (clientId: string) => void;
  onCreated: (clientId: string) => void;
  error?: string;
}) {
  return (
    <div className="flex flex-col gap-3">
      <Field
        label="Client"
        htmlFor="quote-client"
        error={error}
        hint="Le client est copié dans le devis au moment de l'enregistrement."
      >
        <select
          id="quote-client"
          className={inputClass}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">Choisir un client…</option>
          {clients.map((client) => (
            <option key={client.id} value={client.id}>
              {client.name}
              {client.archived ? " (archivé)" : ""}
            </option>
          ))}
        </select>
      </Field>

      <details className="rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
        <summary className="cursor-pointer text-sm font-medium">
          Créer un client sans quitter le devis
        </summary>
        <div className="mt-3">
          <ClientForm
            onCreated={(clientId) => {
              onChange(clientId);
              onCreated(clientId);
            }}
          />
        </div>
      </details>
    </div>
  );
}
