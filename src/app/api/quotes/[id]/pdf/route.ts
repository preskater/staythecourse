import { forbiddenResponse, requireApiAccess } from "@/lib/auth/guard";
import { hasPermission } from "@/modules/identity/permissions";
import { recordAuditEvent, recordAuditEventSafely } from "@/modules/audit/repository";
import { toQuoteDocumentData } from "@/modules/micro-business/quotes";
import { renderQuotePdf } from "@/modules/micro-business/quote-pdf";
import { findQuote } from "@/modules/micro-business/repository";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Downloads one quote as a PDF.
 *
 * Route Handlers are outside the middleware's redirect: the session, the active module
 * and the export permission are checked here. The lookup is workspace-scoped, so a
 * foreign identifier is a 404. The audit entry is written before the file leaves; if it
 * cannot be written, the file is withheld.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await requireApiAccess("export", "micro-business");
  if (user instanceof Response) {
    return user;
  }
  if (!hasPermission(user.workspace, "read-financial")) {
    return forbiddenResponse();
  }

  const { id } = await context.params;
  const quote = await findQuote(user.workspace.id, id);
  if (!quote) {
    return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  }

  let pdf: Uint8Array;
  try {
    pdf = await renderQuotePdf(toQuoteDocumentData(quote));
  } catch (error) {
    console.error(`[quote-pdf] ${error instanceof Error ? error.name : typeof error}`);
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "quote.pdf",
      entityType: "QUOTE",
      entityId: quote.id,
      outcome: "FAILED",
    });
    return Response.json(
      { error: "pdf_unavailable", message: "Le PDF n'a pas pu être généré." },
      { status: 500, headers: NO_STORE },
    );
  }

  try {
    await recordAuditEvent({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "quote.pdf",
      entityType: "QUOTE",
      entityId: quote.id,
      outcome: "SUCCESS",
      metadata: { lines: quote.lines.length },
    });
  } catch {
    return Response.json({ error: "audit_unavailable" }, { status: 500, headers: NO_STORE });
  }

  const filename = `Devis-${quote.number.replace(/[^A-Za-z0-9._-]/g, "_")}.pdf`;
  const bytes = pdf.buffer.slice(
    pdf.byteOffset,
    pdf.byteOffset + pdf.byteLength,
  ) as ArrayBuffer;

  return new Response(bytes, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
