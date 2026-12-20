import type Decimal from "decimal.js";
import { z } from "zod";
import { formatMonthLabel, isValidMonthKey, parseMonthKey, toDateOnlyString } from "@/lib/dates";
import { billingBehaviour, type BillingModel } from "./domain";
import { resolveProject, type MappingSelector, type ProjectMapping } from "./mapping";

/**
 * Detection of completed work that no invoice covers (M15-05): pure functions, no I/O,
 * no clock. Findings are recomputed on read from the stored merged activity, the
 * repository-to-project mappings and the manual invoices — re-running never creates a
 * duplicate. Decisions (link, dismiss, draft) are append-only records in the database.
 *
 * Rules, stated as observations, never as certainty:
 *
 * - **Window**: the last `UNBILLED_WINDOW_MONTHS` calendar months ending with the
 *   as-of month (the workspace's calendar day). Only merge instants converted to the
 *   workspace time zone's calendar day count.
 * - **Activity**: pull requests with state MERGED, resolved to one project by the
 *   repository-to-project rules (M14-01). Ambiguous or unmapped pull requests are
 *   skipped, never guessed; internal and non-billable projects are never flagged.
 * - **Coverage**: a project and month is covered when the project has a manual invoice
 *   (`RevenueDocument`, kind INVOICE) issued within that same calendar month. Retainer
 *   projects follow the same rule; credit notes never cover; imported provider
 *   invoices are not checked here.
 * - **Finding**: an uncovered project and month with at least one merged pull request.
 *   Its evidence lists each pull request (repository, number, title, URL, merge day,
 *   mapping rule). The latest decision for the project and month is the active status;
 *   with none the finding is open.
 * - **Draft billing action**: only a recorded label suggestion; nothing is invoiced,
 *   quoted or sent.
 */

export const UNBILLED_WINDOW_MONTHS = 12;

export const UNBILLED_ACTIONS = ["LINK_INVOICE", "DISMISS", "DRAFT_BILLING"] as const;
export type UnbilledAction = (typeof UNBILLED_ACTIONS)[number];

export const UNBILLED_ACTION_LABELS: Record<UnbilledAction, string> = {
  LINK_INVOICE: "Facture rattachée",
  DISMISS: "Écartée",
  DRAFT_BILLING: "Brouillon d'action de facturation",
};

export const UNBILLED_REASON_MAX = 1000;

export type UnbilledProjectRecord = {
  id: string;
  name: string;
  billingModel: BillingModel;
  archived: boolean;
};

/** One merged pull request; `mergedOn` is the merge calendar day in the workspace zone. */
export type UnbilledMergedPullRequest = {
  id: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  mergedOn: Date;
  branch: string | null;
  paths: readonly string[];
};

export type UnbilledInvoiceRecord = {
  id: string;
  projectId: string;
  kind: "INVOICE" | "CREDIT_NOTE";
  issuedOn: Date;
  amount: Decimal;
  currency: string;
};

export type UnbilledDecisionRecord = {
  id: string;
  projectId: string;
  periodMonth: string;
  action: UnbilledAction;
  invoiceId: string | null;
  reason: string | null;
  createdBy: string;
  createdAt: Date;
};

export type UnbilledInputs = {
  projects: readonly UnbilledProjectRecord[];
  mappings: readonly ProjectMapping[];
  pullRequests: readonly UnbilledMergedPullRequest[];
  invoices: readonly UnbilledInvoiceRecord[];
  /** Every stored decision of the workspace; the latest per project and month wins. */
  decisions: readonly UnbilledDecisionRecord[];
};

export type UnbilledEvidenceRow = {
  pullRequestId: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  mergedOn: Date;
  rule: { selector: MappingSelector; value: string };
};

export type UnbilledFinding = {
  projectId: string;
  projectName: string;
  monthKey: string;
  evidence: UnbilledEvidenceRow[];
  /** Latest decision for this project and month; `null` while the finding is open. */
  decision: UnbilledDecisionRecord | null;
  /** Suggested label for a draft billing action; never creates a document. */
  draftLabel: string;
};

export type UnbilledSkipped = {
  outsideWindow: number;
  unmapped: number;
  nonBillable: number;
};

export type UnbilledDetection = {
  window: { fromMonth: string; toMonth: string };
  findings: UnbilledFinding[];
  skipped: UnbilledSkipped;
};

function keyOf(projectId: string, monthKey: string): string {
  return `${projectId}\u0000${monthKey}`;
}

export function monthKeyOfDay(day: Date): string {
  return toDateOnlyString(day).slice(0, 7);
}

/** Shifts a `YYYY-MM` key by a number of months. */
export function shiftMonthKey(monthKey: string, delta: number): string {
  const { year, month } = parseMonthKey(monthKey);
  const index = year * 12 + (month - 1) + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** The calendar months examined, ending with the as-of month. */
export function unbilledWindow(
  asOf: Date,
  months: number = UNBILLED_WINDOW_MONTHS,
): { fromMonth: string; toMonth: string } {
  if (!Number.isInteger(months) || months < 1) {
    throw new RangeError(`Invalid month window: ${months}`);
  }
  const toMonth = monthKeyOfDay(asOf);
  return { fromMonth: shiftMonthKey(toMonth, -(months - 1)), toMonth };
}

/** Suggested label of a draft billing action, derived from the project and month. */
export function unbilledDraftLabel(projectName: string, monthKey: string): string {
  const { year, month } = parseMonthKey(monthKey);
  return `Prestation — ${projectName} — ${formatMonthLabel(year, month)}`;
}

/** Latest decision wins: createdAt, then id (ascending), all deterministic. */
function isNewerDecision(candidate: UnbilledDecisionRecord, current: UnbilledDecisionRecord): boolean {
  if (candidate.createdAt.getTime() !== current.createdAt.getTime()) {
    return candidate.createdAt > current.createdAt;
  }
  return candidate.id < current.id;
}

export function calculateUnbilledWork(
  inputs: UnbilledInputs,
  asOf: Date,
  options: { windowMonths?: number } = {},
): UnbilledDetection {
  const window = unbilledWindow(asOf, options.windowMonths ?? UNBILLED_WINDOW_MONTHS);
  const projectsById = new Map(inputs.projects.map((project) => [project.id, project]));
  const skipped: UnbilledSkipped = { outsideWindow: 0, unmapped: 0, nonBillable: 0 };

  const groups = new Map<string, { project: UnbilledProjectRecord; monthKey: string; evidence: UnbilledEvidenceRow[] }>();

  for (const pullRequest of inputs.pullRequests) {
    if (pullRequest.mergedOn > asOf) {
      skipped.outsideWindow += 1;
      continue;
    }
    const monthKey = monthKeyOfDay(pullRequest.mergedOn);
    if (monthKey < window.fromMonth || monthKey > window.toMonth) {
      skipped.outsideWindow += 1;
      continue;
    }

    const resolution = resolveProject(inputs.mappings, {
      repository: pullRequest.repository,
      labels: [],
      milestone: null,
      branch: pullRequest.branch,
      paths: pullRequest.paths,
    });
    if (resolution.status !== "resolved") {
      skipped.unmapped += 1;
      continue;
    }
    const project = projectsById.get(resolution.projectId);
    if (!project) {
      skipped.unmapped += 1;
      continue;
    }
    if (!billingBehaviour(project.billingModel).billable) {
      skipped.nonBillable += 1;
      continue;
    }

    const key = keyOf(project.id, monthKey);
    const group = groups.get(key) ?? { project, monthKey, evidence: [] };
    group.evidence.push({
      pullRequestId: pullRequest.id,
      repository: pullRequest.repository,
      number: pullRequest.number,
      title: pullRequest.title,
      url: pullRequest.url,
      mergedOn: pullRequest.mergedOn,
      rule: { selector: resolution.match.selector, value: resolution.match.value },
    });
    groups.set(key, group);
  }

  // Covered: a manual invoice of the project issued within the same calendar month.
  // Credit notes never cover; a future invoice cannot cover the as-of day.
  const coveredKeys = new Set<string>();
  for (const invoice of inputs.invoices) {
    if (invoice.kind !== "INVOICE" || invoice.issuedOn > asOf) continue;
    coveredKeys.add(keyOf(invoice.projectId, monthKeyOfDay(invoice.issuedOn)));
  }

  const latestDecisionByKey = new Map<string, UnbilledDecisionRecord>();
  for (const decision of inputs.decisions) {
    const key = keyOf(decision.projectId, decision.periodMonth);
    const current = latestDecisionByKey.get(key);
    if (!current || isNewerDecision(decision, current)) latestDecisionByKey.set(key, decision);
  }

  const findings: UnbilledFinding[] = [];
  for (const [key, group] of groups) {
    if (coveredKeys.has(key)) continue;
    const evidence = [...group.evidence].sort(
      (left, right) =>
        left.mergedOn.getTime() - right.mergedOn.getTime() ||
        left.repository.localeCompare(right.repository) ||
        left.number - right.number,
    );
    findings.push({
      projectId: group.project.id,
      projectName: group.project.name,
      monthKey: group.monthKey,
      evidence,
      decision: latestDecisionByKey.get(key) ?? null,
      draftLabel: unbilledDraftLabel(group.project.name, group.monthKey),
    });
  }

  findings.sort(
    (left, right) =>
      right.monthKey.localeCompare(left.monthKey) ||
      left.projectName.localeCompare(right.projectName, "fr") ||
      left.projectId.localeCompare(right.projectId),
  );

  return { window, findings, skipped };
}

/* Form and action contract, strings only like every other form of the app. */

const periodMonthField = z
  .string()
  .trim()
  .refine(isValidMonthKey, "Mois attendu au format AAAA-MM.");

const decisionBase = {
  projectId: z.string().trim().min(1, "Projet manquant."),
  periodMonth: periodMonthField,
};

export const unbilledDecisionInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("LINK_INVOICE"),
    ...decisionBase,
    invoiceId: z.string().trim().min(1, "Facture manquante."),
  }),
  z.object({
    action: z.literal("DISMISS"),
    ...decisionBase,
    reason: z
      .string()
      .trim()
      .min(1, "La justification est requise.")
      .max(UNBILLED_REASON_MAX, `La justification est limitée à ${UNBILLED_REASON_MAX} caractères.`),
  }),
  z.object({
    action: z.literal("DRAFT_BILLING"),
    ...decisionBase,
  }),
]);

export type UnbilledDecisionFormValues = z.input<typeof unbilledDecisionInputSchema>;
export type ValidatedUnbilledDecision = z.output<typeof unbilledDecisionInputSchema>;
