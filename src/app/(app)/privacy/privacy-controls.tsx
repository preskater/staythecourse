"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ActionResult } from "@/lib/actions";
import type { ConnectionConsentKind } from "@/modules/privacy/domain";
import type { RetentionPolicyKey } from "@/modules/retention/domain";
import {
  deleteCapturedContentAction,
  setConnectionContentConsentAction,
  setRetentionPolicyAction,
  setWorkspaceContentConsentAction,
} from "./actions";

/**
 * One pending state per control, sharing the refresh path. The Server Actions are the
 * guard: a refused change writes nothing and returns the same message to a forged call.
 */
function usePrivacyAction() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function run(action: () => Promise<ActionResult>): void {
    setError(null);
    setMessage(null);

    startTransition(async () => {
      const outcome = await action();
      if (outcome.status !== "ok") {
        setError(outcome.message ?? "Action refusée.");
        return;
      }
      setMessage(outcome.message ?? null);
      router.refresh();
    });
  }

  return { error, message, pending, run };
}

function Feedback({ error, message }: { error: string | null; message: string | null }) {
  if (!error && !message) return null;
  return (
    <span
      className={`text-xs ${error ? "text-rose-700 dark:text-rose-400" : "text-emerald-700 dark:text-emerald-400"}`}
      role={error ? "alert" : "status"}
    >
      {error ?? message}
    </span>
  );
}

export function WorkspaceConsentButton({
  enabled,
  capturedCount,
}: {
  enabled: boolean;
  capturedCount: number;
}) {
  const { error, message, pending, run } = usePrivacyAction();

  return (
    <span className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          if (
            enabled &&
            !window.confirm(
              `Désactiver le consentement ? ${capturedCount} contenu(s) capturé(s) seront supprimés immédiatement.`,
            )
          ) {
            return;
          }
          run(() => setWorkspaceContentConsentAction({ enabled: !enabled }));
        }}
        className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        {pending ? "…" : enabled ? "Désactiver et supprimer" : "Activer le consentement"}
      </button>
      <Feedback error={error} message={message} />
    </span>
  );
}

export function ConnectionConsentButton({
  kind,
  connectionId,
  enabled,
}: {
  kind: ConnectionConsentKind;
  connectionId: string;
  enabled: boolean;
}) {
  const { error, message, pending, run } = usePrivacyAction();

  return (
    <span className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          run(() =>
            setConnectionContentConsentAction({
              kind,
              connectionId,
              enabled: !enabled,
            }),
          )
        }
        className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        {pending ? "…" : enabled ? "Retirer le consentement" : "Autoriser la connexion"}
      </button>
      <Feedback error={error} message={message} />
    </span>
  );
}

export function DeleteCapturedContentButton({ count }: { count: number }) {
  const { error, message, pending, run } = usePrivacyAction();

  return (
    <span className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending || count === 0}
        onClick={() => {
          if (
            !window.confirm(
              `Supprimer définitivement ${count} contenu(s) capturé(s) ? Cette action est irréversible.`,
            )
          ) {
            return;
          }
          run(() => deleteCapturedContentAction({ confirm: "yes" }));
        }}
        className="rounded-md border border-rose-300 px-3 py-1.5 text-sm text-rose-700 hover:bg-rose-50 disabled:opacity-60 dark:border-rose-900 dark:text-rose-400 dark:hover:bg-rose-950"
      >
        {pending ? "…" : "Supprimer tout le contenu capturé"}
      </button>
      <Feedback error={error} message={message} />
    </span>
  );
}

type RetentionMode = "default" | "custom" | "never";

const RETENTION_MODE_LABELS: Record<RetentionMode, string> = {
  default: "Par défaut",
  custom: "Personnalisé",
  never: "Jamais",
};

/** Owner-only editor for one retention window (M18-06). */
export function RetentionPolicyForm({
  dataClass,
  defaultDays,
  override,
}: {
  dataClass: RetentionPolicyKey;
  defaultDays: number | null;
  /** `undefined` = no override (default); `null` = never; number = custom. */
  override: number | null | undefined;
}) {
  const { error, message, pending, run } = usePrivacyAction();
  const initialMode: RetentionMode =
    override === undefined ? "default" : override === null ? "never" : "custom";
  const [mode, setMode] = useState<RetentionMode>(initialMode);
  const [days, setDays] = useState(
    override === undefined || override === null ? String(defaultDays ?? 365) : String(override),
  );

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        run(() =>
          setRetentionPolicyAction({
            dataClass,
            mode,
            days: mode === "custom" ? days : undefined,
          }),
        );
      }}
    >
      <select
        aria-label="Mode de rétention"
        value={mode}
        onChange={(event) => setMode(event.target.value as RetentionMode)}
        className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
      >
        {(["default", "custom", "never"] as RetentionMode[]).map((value) => (
          <option key={value} value={value}>
            {value === "default" && defaultDays !== null
              ? `Par défaut (${defaultDays} j)`
              : value === "default"
                ? "Par défaut (jamais)"
                : RETENTION_MODE_LABELS[value]}
          </option>
        ))}
      </select>
      {mode === "custom" ? (
        <input
          aria-label="Jours de rétention"
          type="number"
          min={1}
          max={36500}
          required
          value={days}
          onChange={(event) => setDays(event.target.value)}
          className="w-24 rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
        />
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800"
      >
        {pending ? "…" : "Enregistrer"}
      </button>
      <Feedback error={error} message={message} />
    </form>
  );
}
