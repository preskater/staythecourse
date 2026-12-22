import { requireApiAccess } from "@/lib/auth/guard";
import { createCsvResponse } from "@/lib/csv";
import { auditUnavailableResponse } from "@/lib/export-route";
import { recordAuditEvent } from "@/modules/audit/repository";
import {
  InvalidLoanTermsError,
  amortiseLoan,
} from "@/modules/loans/amortisation";
import { buildLoanScheduleCsv } from "@/modules/loans/schedule-csv";
import {
  loanSimulationInputSchema,
  simulationFieldName,
  toLoanTerms,
} from "@/modules/loans/simulation";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 16_384;

function isJsonContentType(value: string | null): boolean {
  return value?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function readLimitedText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return null;
  }
  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged);
}

function fieldErrorsOf(issues: readonly { path: PropertyKey[]; message: string }[]) {
  const errors: Record<string, string[]> = {};
  for (const issue of issues) {
    const field = issue.path.map(String).join(".") || "root";
    errors[field] = [...(errors[field] ?? []), issue.message];
  }
  return errors;
}

/**
 * CSV of a simulated loan's amortisation schedule (M21-07, non-persistent).
 *
 * The input is the same JSON payload the simulation action accepts; it is validated
 * again and the schedule is recomputed server-side with the #162 engine. Nothing is
 * stored, logged or echoed in the fixed filename (`simulation-pret.csv`), and the
 * audit entry carries counts only. Only `application/json` is accepted, so a
 * cross-origin simple form cannot trigger it.
 */
export async function POST(request: Request): Promise<Response> {
  const user = await requireApiAccess("export", "budget");
  if (user instanceof Response) {
    return user;
  }

  if (!isJsonContentType(request.headers.get("content-type"))) {
    return Response.json({ error: "unsupported_media_type" }, { status: 415, headers: NO_STORE });
  }

  let raw: string | null;
  try {
    raw = await readLimitedText(request, MAX_BODY_BYTES);
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400, headers: NO_STORE });
  }
  if (raw === null) {
    return Response.json({ error: "payload_too_large" }, { status: 413, headers: NO_STORE });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400, headers: NO_STORE });
  }

  const parsed = loanSimulationInputSchema.safeParse(payload);
  if (!parsed.success) {
    return Response.json(
      { error: "invalid_simulation", fieldErrors: fieldErrorsOf(parsed.error.issues) },
      { status: 400, headers: NO_STORE },
    );
  }

  let schedule;
  try {
    schedule = amortiseLoan(toLoanTerms(parsed.data));
  } catch (error) {
    if (error instanceof InvalidLoanTermsError) {
      const fieldErrors: Record<string, string[]> = {};
      for (const issue of error.issues) {
        const field = simulationFieldName(issue.field);
        fieldErrors[field] = [...(fieldErrors[field] ?? []), issue.message];
      }
      return Response.json(
        { error: "invalid_simulation", fieldErrors },
        { status: 400, headers: NO_STORE },
      );
    }
    throw error;
  }

  const { csv, rowCount } = buildLoanScheduleCsv(schedule, { feesKnown: true });

  try {
    await recordAuditEvent({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "export.loans",
      entityType: "EXPORT",
      outcome: "SUCCESS",
      metadata: {
        entity: "loan_simulation",
        rows: rowCount,
        truncated: false,
      },
    });
  } catch {
    return auditUnavailableResponse();
  }

  return createCsvResponse(csv, "simulation-pret.csv", { truncated: false });
}
