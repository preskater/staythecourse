import {
  BANK_CALLBACK_BODY_MAX_BYTES,
  bankCallbackPayloadSchema,
  bankStateQuerySchema,
} from "@/modules/bank/domain";
import { handleBankCallback } from "@/modules/bank/connection-service";
import { readBodyLimited } from "@/modules/bank/http";

/**
 * finAPI server-to-server callback (`callbacks.finalised`, M20-02).
 *
 * There is no browser session here: the unguessable single-use state carried in the
 * URL identifies the attempt, and the body must name the same hosted form. Every
 * parameter is untrusted. The answer is always an empty 204, which reveals nothing
 * about whether the state exists, has expired or belongs elsewhere.
 *
 * The work is bounded: resolve the form through finAPI and store the connection
 * state. A full transaction import never runs inline (M20-04, M20-05).
 */
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const state = bankStateQuerySchema.safeParse(
    new URL(request.url).searchParams.get("state"),
  );

  if (!state.success) {
    return noContent();
  }

  const text = await readBodyLimited(request, BANK_CALLBACK_BODY_MAX_BYTES);
  if (text === null) {
    return noContent();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return noContent();
  }

  const payload = bankCallbackPayloadSchema.safeParse(parsed);
  if (!payload.success) {
    return noContent();
  }

  try {
    await handleBankCallback({ stateId: state.data, payload: payload.data });
  } catch (error) {
    // The body and the identifiers stay out of the log; only the error type is named.
    console.error(
      `[bank] callback failed: ${error instanceof Error ? error.name : "unknown"}`,
    );
  }

  return noContent();
}

function noContent(): Response {
  return new Response(null, {
    status: 204,
    headers: { "cache-control": "no-store" },
  });
}
