import { serveCsvExport } from "@/lib/export-route";

/**
 * CSV export of recommendations (`?entity=recommendations` on the umbrella route).
 *
 * The columns, the owner scoping, the row bound and the audit entry live in
 * `lib/exports.ts` and `lib/export-route.ts`, shared with `/api/export`.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return serveCsvExport(request, "recommendations");
}
