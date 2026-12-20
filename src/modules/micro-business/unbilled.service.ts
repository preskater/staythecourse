import type Decimal from "decimal.js";
import type { SessionUser } from "@/lib/auth/guard";
import { todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import {
  calculateUnbilledWork,
  type UnbilledDecisionRecord,
  type UnbilledFinding,
  type UnbilledSkipped,
} from "./unbilled";
import { readLinkInvoices, readUnbilledInputs } from "./unbilled.repository";

export type UnbilledInvoiceOption = {
  id: string;
  issuedOn: Date;
  amount: Decimal;
  currency: string;
};

export type UnbilledDecisionView = UnbilledDecisionRecord & {
  projectName: string | null;
  invoice: UnbilledInvoiceOption | null;
};

export type UnbilledProjectInvoices = {
  projectId: string;
  invoices: UnbilledInvoiceOption[];
};

export type UnbilledWorkView = {
  asOf: Date;
  window: { fromMonth: string; toMonth: string };
  findings: UnbilledFinding[];
  /** Every stored decision, newest first (history). */
  decisions: UnbilledDecisionView[];
  skipped: UnbilledSkipped;
  truncated: boolean;
  /** Manual invoices per project, for the link select. */
  projectInvoices: UnbilledProjectInvoices[];
};

/**
 * Unbilled completed work entry point (M15-05): read the workspace's merged activity,
 * mappings, invoices and decisions; run the pure detection. No cost, margin or rate is
 * read, so every member with the module can consult it.
 */
export async function getUnbilledWork(
  user: Pick<SessionUser, "workspace">,
  options: { asOf?: Date; timeZone?: string } = {},
): Promise<UnbilledWorkView> {
  const workspace = user.workspace;
  const asOf = options.asOf ?? todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);
  const timeZone = options.timeZone ?? publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE;

  const { inputs, truncated } = await readUnbilledInputs(workspace.id, { asOf, timeZone });
  const detection = calculateUnbilledWork(inputs, asOf);

  // Link options read the findings' projects only; decision invoice labels are resolved
  // through the invoice identifiers the decisions name.
  const linkInvoices = await readLinkInvoices(workspace.id, {
    projectIds: [...new Set(detection.findings.map((finding) => finding.projectId))].sort(),
    invoiceIds: [
      ...new Set(
        inputs.decisions
          .map((decision) => decision.invoiceId)
          .filter((id): id is string => id !== null),
      ),
    ].sort(),
  });

  const projectNames = new Map(inputs.projects.map((project) => [project.id, project.name]));
  const invoiceById = new Map(linkInvoices.map((invoice) => [invoice.id, invoice]));

  const decisions: UnbilledDecisionView[] = [...inputs.decisions]
    .sort(
      (left, right) =>
        right.createdAt.getTime() - left.createdAt.getTime() || left.id.localeCompare(right.id),
    )
    .map((decision) => {
      const invoice = decision.invoiceId === null ? null : (invoiceById.get(decision.invoiceId) ?? null);
      return {
        ...decision,
        projectName: projectNames.get(decision.projectId) ?? null,
        invoice: invoice
          ? {
              id: invoice.id,
              issuedOn: invoice.issuedOn,
              amount: invoice.amount,
              currency: invoice.currency,
            }
          : null,
      };
    });

  const byProject = new Map<string, UnbilledInvoiceOption[]>();
  for (const invoice of linkInvoices) {
    const list = byProject.get(invoice.projectId) ?? [];
    list.push({
      id: invoice.id,
      issuedOn: invoice.issuedOn,
      amount: invoice.amount,
      currency: invoice.currency,
    });
    byProject.set(invoice.projectId, list);
  }
  const projectInvoices: UnbilledProjectInvoices[] = [...byProject.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([projectId, invoices]) => ({
      projectId,
      invoices: invoices.sort(
        (left, right) => right.issuedOn.getTime() - left.issuedOn.getTime() || left.id.localeCompare(right.id),
      ),
    }));

  return {
    asOf,
    window: detection.window,
    findings: detection.findings,
    decisions,
    skipped: detection.skipped,
    truncated,
    projectInvoices,
  };
}
