import { requireApiUser } from "@/lib/auth/guard";
import { handleBankReturn } from "@/modules/bank/connection-service";
import { BANK_RETURN_PATH, bankStateQuerySchema } from "@/modules/bank/domain";

/**
 * Browser return after the hosted form (M20-02).
 *
 * This route does have a session: it consumes the single-use state bound to the
 * session, user and workspace, resolves the form through finAPI, then redirects to a
 * fixed allowlisted path. No `returnTo` parameter is accepted, so a tampered link
 * cannot send the owner elsewhere.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const user = await requireApiUser();

  if (!user) {
    return redirectTo(request, "/login");
  }

  const state = bankStateQuerySchema.safeParse(
    new URL(request.url).searchParams.get("state"),
  );

  if (!state.success) {
    return redirectTo(request, `${BANK_RETURN_PATH}?bank=invalid`);
  }

  const result = await handleBankReturn({
    stateId: state.data,
    workspaceId: user.workspace.id,
    userId: user.id,
    sessionId: user.sessionId,
  }).catch(() => null);

  if (!result) {
    return redirectTo(request, `${BANK_RETURN_PATH}?bank=invalid`);
  }

  return redirectTo(
    request,
    `${BANK_RETURN_PATH}?bank=${result.status.toLowerCase()}`,
  );
}

function redirectTo(request: Request, path: string): Response {
  return Response.redirect(new URL(path, request.url), 303);
}
