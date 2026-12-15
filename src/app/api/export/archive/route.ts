import { requireApiAccess } from "@/lib/auth/guard";
import { buildWorkspaceArchive } from "@/lib/export-archive";
import { auditUnavailableResponse } from "@/lib/export-route";
import { recordAuditEvent } from "@/modules/audit/repository";

/**
 * Normalized JSON workspace archive (M18-05).
 *
 * Same guard order as every export: 401 signed out, 403 without `export`, `no-store`,
 * one audit entry written before the file leaves (a failed write withholds the file).
 * Each collection is bounded and permission-filtered inside the builder.
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const user = await requireApiAccess("export");

  if (user instanceof Response) {
    return user;
  }

  let result;
  try {
    result = await buildWorkspaceArchive(user);
  } catch (error) {
    console.error(`[export-archive] ${error instanceof Error ? error.name : typeof error}`);
    return Response.json(
      { error: "export_failed" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    await recordAuditEvent({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "export.archive",
      entityType: "EXPORT",
      outcome: "SUCCESS",
      metadata: {
        sections: result.includedSections,
        omitted: result.archive.omitted.length,
        rows: result.totalRows,
        truncated: result.archive.truncated.length > 0,
      },
    });
  } catch {
    return auditUnavailableResponse();
  }

  return new Response(JSON.stringify(result.archive), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${result.fileName}"`,
      "Cache-Control": "no-store",
    },
  });
}
