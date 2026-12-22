import { requireApiAccess } from "@/lib/auth/guard";
import { createCsvResponse } from "@/lib/csv";
import { auditUnavailableResponse } from "@/lib/export-route";
import { recordAuditEvent } from "@/modules/audit/repository";
import { loanScheduleFor } from "@/modules/loans/reimbursement";
import { findLoan } from "@/modules/loans/repository";
import { buildLoanScheduleCsv } from "@/modules/loans/schedule-csv";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * CSV amortisation schedule of one stored loan (M21-07).
 *
 * Session, export permission, active budget module and workspace scoping come first:
 * a foreign or unknown identifier is a 404. The schedule comes from the #162 engine;
 * a loan without usable terms answers 422 with the missing fields (or the engine's
 * reason for invalid ones) and no file — no schedule is invented. Unrecorded fees
 * leave the fees, total cost and TAEG cells empty. The audit entry carries identifiers
 * and counts only. The filename is fixed: no label, amount or identifier in it.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await requireApiAccess("export", "budget");
  if (user instanceof Response) {
    return user;
  }

  const { id } = await context.params;
  const loan = await findLoan(user.workspace.id, id);
  if (!loan) {
    return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  }

  const schedule = loanScheduleFor(loan);
  if (!schedule.ok) {
    const unavailable =
      schedule.reason === "MISSING_TERMS"
        ? { missing: schedule.missing }
        : { missing: [], message: schedule.message };
    return Response.json(
      { error: "schedule_unavailable", ...unavailable },
      { status: 422, headers: NO_STORE },
    );
  }

  const { csv, rowCount } = buildLoanScheduleCsv(schedule.schedule, {
    feesKnown: loan.fees !== null,
  });

  try {
    await recordAuditEvent({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "export.loans",
      entityType: "EXPORT",
      outcome: "SUCCESS",
      metadata: {
        entity: "loan_schedule",
        loanId: loan.id,
        rows: rowCount,
        truncated: false,
      },
    });
  } catch {
    return auditUnavailableResponse();
  }

  return createCsvResponse(csv, "echeancier-pret.csv", { truncated: false });
}
