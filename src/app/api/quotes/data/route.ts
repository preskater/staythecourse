import { forbiddenResponse, requireApiAccess } from "@/lib/auth/guard";
import { DEFAULT_TIME_ZONE, todayDateOnly } from "@/lib/dates";
import { recordAuditEvent, recordAuditEventSafely } from "@/modules/audit/repository";
import { hasPermission } from "@/modules/identity/permissions";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import {
  buildBusinessTransfer,
  parseBusinessTransfer,
} from "@/modules/micro-business/business-transfer";
import {
  getSellerSetting,
  importBusinessTransfer,
  listClients,
  listPaymentAccounts,
  listQuotes,
} from "@/modules/micro-business/repository";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY = 5_000_000;

/**
 * JSON backup of the quote data.
 *
 * GET: the seller settings, every client, every quote and its lines. The file is a copy
 * of personal and commercial data, so it is audited before it leaves.
 *
 * POST: an additive import. The role is checked twice (the coarse `write` permission
 * and the business-record rule), the body is capped, and the payload is validated
 * before the transaction. Nothing is deleted and an existing quote number is skipped.
 */
export async function GET(): Promise<Response> {
  const user = await requireApiAccess("export", "micro-business");
  if (user instanceof Response) {
    return user;
  }
  if (!hasPermission(user.workspace, "read-financial")) {
    return forbiddenResponse();
  }

  const [seller, clients, quotes, paymentAccounts] = await Promise.all([
    getSellerSetting(user.workspace.id),
    listClients(user.workspace.id),
    listQuotes(user.workspace.id),
    listPaymentAccounts(user.workspace.id),
  ]);

  if (!seller) {
    return Response.json(
      {
        error: "settings_missing",
        message:
          "Renseignez d'abord les paramètres de l'émetteur : l'export les inclut.",
      },
      { status: 400, headers: NO_STORE },
    );
  }

  const payload = buildBusinessTransfer({
    seller,
    clients,
    quotes,
    paymentAccounts,
  });

  try {
    await recordAuditEvent({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "quote.export",
      entityType: "EXPORT",
      outcome: "SUCCESS",
      metadata: { quotes: quotes.length, clients: clients.length },
    });
  } catch {
    return Response.json({ error: "audit_unavailable" }, { status: 500, headers: NO_STORE });
  }

  const date = todayDateOnly(DEFAULT_TIME_ZONE).toISOString().slice(0, 10);

  return new Response(JSON.stringify(payload, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="devis-export-${date}.json"`,
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  const user = await requireApiAccess("write-financial", "micro-business");
  if (user instanceof Response) {
    return user;
  }
  if (!canManageBusinessRecords(user.workspace)) {
    return Response.json({ error: "forbidden" }, { status: 403, headers: NO_STORE });
  }

  const text = await request.text();
  if (text.length > MAX_BODY) {
    return Response.json(
      { error: "payload_too_large", message: "Le fichier dépasse 5 Mo." },
      { status: 413, headers: NO_STORE },
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return Response.json(
      { error: "invalid_json", message: "Le fichier n'est pas un JSON valide." },
      { status: 400, headers: NO_STORE },
    );
  }

  const parsed = parseBusinessTransfer(json);
  if (!parsed.ok) {
    return Response.json(
      { error: "invalid_payload", message: parsed.message },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const outcome = await importBusinessTransfer(user.workspace.id, parsed.data);
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "quote.import",
      entityType: "QUOTE",
      outcome: "SUCCESS",
      metadata: outcome,
    });

    return Response.json(outcome, { headers: NO_STORE });
  } catch (error) {
    console.error(`[quote-import] ${error instanceof Error ? error.name : typeof error}`);
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "quote.import",
      entityType: "QUOTE",
      outcome: "FAILED",
    });

    return Response.json(
      { error: "import_failed", message: "Import impossible : rien n'a été modifié." },
      { status: 500, headers: NO_STORE },
    );
  }
}
