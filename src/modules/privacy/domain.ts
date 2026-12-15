/**
 * Developer telemetry privacy vocabulary (M18-03). Pure, no I/O.
 *
 * Metadata-only is the default everywhere. Prompt/completion content is accepted only
 * with an explicit workspace consent, stored in its own isolated table and never
 * rendered by the application. Connection flags refine consent for connection-scoped
 * sources; effective consent is the workspace flag AND (when applicable) the
 * connection flag.
 */

export const CONNECTION_CONSENT_KINDS = ["INTEGRATION", "AI_CONNECTION"] as const;
export type ConnectionConsentKind = (typeof CONNECTION_CONSENT_KINDS)[number];

/** Maximum length of one captured prompt or completion, in characters. */
export const MAX_CAPTURED_CONTENT_LENGTH = 200_000;

/** Dedicated content retention (M18-03/M18-06): captured text is kept 30 days by default. */
export const CONTENT_RETENTION_DAYS = 30;

export type CapturedContent = {
  readonly prompt?: string;
  readonly completion?: string;
};

/** Refused when content arrives without the required workspace or connection consent. */
export class ContentConsentRequiredError extends Error {
  constructor(
    message = "Content capture requires explicit workspace consent.",
  ) {
    super(message);
    this.name = "ContentConsentRequiredError";
  }
}

/** Invalid captured content, carrying the field and a safe reason (never the text). */
export class InvalidCapturedContentError extends Error {
  constructor(
    readonly field: "prompt" | "completion",
    readonly reason: string,
  ) {
    super(`Invalid captured ${field}: ${reason}`);
    this.name = "InvalidCapturedContentError";
  }
}

function text(value: unknown, field: "prompt" | "completion"): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new InvalidCapturedContentError(field, "expected text");
  }
  if (value.length === 0) {
    throw new InvalidCapturedContentError(field, "is empty");
  }
  if (value.length > MAX_CAPTURED_CONTENT_LENGTH) {
    throw new InvalidCapturedContentError(
      field,
      `at most ${MAX_CAPTURED_CONTENT_LENGTH} characters`,
    );
  }
  if (value.includes("\u0000")) {
    throw new InvalidCapturedContentError(field, "contains a NUL character");
  }
  return value;
}

/**
 * Validates optional prompt/completion content from an ingestion payload.
 * Returns `undefined` when neither field is present.
 */
export function validateCapturedContent(
  prompt: unknown,
  completion: unknown,
): CapturedContent | undefined {
  const parsedPrompt = text(prompt, "prompt");
  const parsedCompletion = text(completion, "completion");

  if (parsedPrompt === undefined && parsedCompletion === undefined) {
    return undefined;
  }

  return {
    ...(parsedPrompt !== undefined ? { prompt: parsedPrompt } : {}),
    ...(parsedCompletion !== undefined ? { completion: parsedCompletion } : {}),
  };
}

/** Effective consent for a connection-scoped source: both gates must be on. */
export function effectiveConnectionConsent(
  workspaceConsent: boolean,
  connectionConsent: boolean,
): boolean {
  return workspaceConsent === true && connectionConsent === true;
}

export const CONNECTION_CONSENT_KIND_LABELS: Record<ConnectionConsentKind, string> = {
  INTEGRATION: "Intégration",
  AI_CONNECTION: "Fournisseur IA",
};
