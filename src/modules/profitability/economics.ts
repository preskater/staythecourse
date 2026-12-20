import Decimal from "decimal.js";
import { ACTUALITY_LABELS } from "@/modules/ai-costs/actuality";
import { fromCents, toCents } from "@/modules/ai-costs/allocation";
import { fromStoredActuality } from "@/modules/ai-costs/ledger";
import {
  statementOf,
  type RevenueDocumentRecord,
  type RevenueStatus,
} from "@/modules/micro-business/revenue";
import type { ForecastEstimateInput, ProjectForecast } from "./forecast";
import {
  attributeCostEntry,
  calculateProfitability,
  recognisedRevenue,
  type CostEntryInput,
  type ProfitabilityRuleVersion,
  type RevenueDocumentInput,
} from "./rules";

/**
 * Project economics (M15-03): pure functions, no I/O, no clock. One project, lifetime
 * up to the as-of day, per currency, never converted.
 *
 * The page combines three pure blocks so that non-confidential figures are computable
 * without reading the cost ledger:
 *
 * - **Revenue** (`calculateProjectRevenue`) from the project's manual `RevenueDocument`
 *   rows (M10-02) and their settling rows, filtered to dates on or before the as-of day:
 *   invoiced, credit notes, net issued, collected (payments − refunds), written off,
 *   outstanding (statement status), and recognised revenue by the profitability v1 rule.
 *   Imported provider invoices stay outside every total (they are listed for reference).
 * - **Costs** (`calculateProjectCosts`) from profitability rules v1, computed workspace-
 *   wide so overhead is allocated exactly as on every other view; drill-down rows carry
 *   the attributed share of each entry (allocations first, remainder to the entry's
 *   project) and the overhead pool entries.
 * - **Estimate variance** (`calculateEstimateVariance`): each manual remaining-work
 *   estimate implies a completion total = direct cost to date on the estimate's recorded
 *   day + estimated remaining; variance = retained forecast total − implied total
 *   (positive = overrun against the estimate). Unknown forecast total → unknown variance.
 */

export const BILLING_INVOICE_STATUS_LABELS: Record<string, string> = {
  DRAFT: "Brouillon",
  OPEN: "Ouverte",
  PAID: "Payée",
  VOID: "Annulée",
  UNCOLLECTIBLE: "Irrécouvrable",
};

/** Origin of a ledger entry, as the cost overview labels it. */
export function costSourceLabel(entry: {
  sourceKind?: string | null;
  sourceProvider?: string | null;
}): string {
  if (entry.sourceKind === "PROVIDER") {
    return `Fournisseur : ${entry.sourceProvider ?? "inconnu"}`;
  }
  if (entry.sourceKind === "IMPORT") return "Import de fichier";
  if (entry.sourceKind === "MANUAL") return "Saisie manuelle";
  return "Origine inconnue";
}

/** Stored actuality code (uppercase) to its French label; unknown stays visible. */
export function costActualityLabel(actuality: string | null | undefined): string {
  if (!actuality) return "Inconnu";
  try {
    return ACTUALITY_LABELS[fromStoredActuality(actuality)];
  } catch {
    return actuality;
  }
}

export type RevenueSummary = {
  currency: string;
  /** Invoices issued on or before the as-of day. */
  invoiced: Decimal;
  /** Credit notes issued on or before the as-of day. */
  creditNotes: Decimal;
  /** invoiced − credit notes attached to invoices. */
  netIssued: Decimal;
  /** Profitability rules v1 recognised revenue up to the as-of day. */
  recognised: Decimal;
  /** Payments − refunds dated on or before the as-of day. */
  collected: Decimal;
  writtenOff: Decimal;
  outstanding: Decimal;
};

export type RevenueDocumentDrillRow = {
  id: string;
  kind: "INVOICE" | "CREDIT_NOTE";
  issuedOn: Date;
  dueOn: Date | null;
  amount: Decimal;
  currency: string;
  recognisedOn: Date | null;
  recognisedAmount: Decimal | null;
  /** Invoices only (derived by `statementOf` with rows dated up to the as-of day). */
  netIssued: Decimal | null;
  collected: Decimal | null;
  outstanding: Decimal | null;
  writtenOff: Decimal | null;
  status: RevenueStatus | null;
  creditNoteFor: { id: string; issuedOn: Date } | null;
  notes: string | null;
};

export type ProjectRevenueResult = {
  summaries: RevenueSummary[];
  documents: RevenueDocumentDrillRow[];
};

type ZeroTotals = {
  invoiced: bigint;
  creditNotes: bigint;
  recognised: bigint;
  collected: bigint;
  writtenOff: bigint;
  outstanding: bigint;
};

const ZERO = BigInt(0);

/**
 * Revenue of one project up to `asOf`, from its documents and settling rows.
 * A document issued after the as-of day is not shown nor counted.
 */
export function calculateProjectRevenue(
  projectId: string,
  documents: readonly RevenueDocumentRecord[],
  asOf: Date,
): ProjectRevenueResult {
  const totals = new Map<string, ZeroTotals>();
  const totalsOf = (currency: string): ZeroTotals => {
    if (!totals.has(currency)) {
      totals.set(currency, {
        invoiced: ZERO,
        creditNotes: ZERO,
        recognised: ZERO,
        collected: ZERO,
        writtenOff: ZERO,
        outstanding: ZERO,
      });
    }
    return totals.get(currency)!;
  };
  const rows: RevenueDocumentDrillRow[] = [];

  for (const document of documents) {
    if (document.projectId !== projectId || document.issuedOn > asOf) continue;
    const currency = document.currency.trim();
    const sum = totalsOf(currency);

    // Settling rows dated after the as-of day never count, nor do future credit notes.
    const scoped: RevenueDocumentRecord = {
      ...document,
      creditedBy: document.creditedBy.filter((note) => note.issuedOn <= asOf),
      payments: document.payments.filter((payment) => payment.paidOn <= asOf),
      refunds: document.refunds.filter((refund) => refund.refundedOn <= asOf),
      writeOffs: document.writeOffs.filter((entry) => entry.writtenOffOn <= asOf),
    };

    const recognised = recognisedRevenue({
      projectId: document.projectId,
      currency,
      kind: document.kind,
      amount: document.amount,
      issuedOn: document.issuedOn,
      recognizedOn: document.recognizedOn,
      recognizedAmount: document.recognizedAmount,
    });
    if (recognised.day <= asOf) sum.recognised += recognised.cents;

    if (document.kind === "INVOICE") {
      const statement = statementOf(scoped, asOf);
      sum.invoiced += toCents(statement.amount);
      sum.collected += toCents(statement.paid);
      sum.writtenOff += toCents(statement.writtenOff);
      sum.outstanding += toCents(statement.outstanding);

      rows.push({
        id: document.id,
        kind: document.kind,
        issuedOn: document.issuedOn,
        dueOn: document.dueOn,
        amount: document.amount,
        currency,
        recognisedOn: document.recognizedOn,
        recognisedAmount: document.recognizedAmount,
        netIssued: statement.netIssued,
        collected: statement.paid,
        outstanding: statement.outstanding,
        writtenOff: statement.writtenOff,
        status: statement.status,
        creditNoteFor: null,
        notes: document.notes,
      });
    } else {
      sum.creditNotes += toCents(document.amount);
      rows.push({
        id: document.id,
        kind: document.kind,
        issuedOn: document.issuedOn,
        dueOn: document.dueOn,
        amount: document.amount,
        currency,
        recognisedOn: document.recognizedOn,
        recognisedAmount: document.recognizedAmount,
        netIssued: null,
        collected: null,
        outstanding: null,
        writtenOff: null,
        status: null,
        creditNoteFor: document.creditNoteFor,
        notes: document.notes,
      });
    }
  }

  const summaries: RevenueSummary[] = [...totals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, sum]) => ({
      currency,
      invoiced: fromCents(sum.invoiced),
      creditNotes: fromCents(sum.creditNotes),
      netIssued: fromCents(sum.invoiced - sum.creditNotes),
      recognised: fromCents(sum.recognised),
      collected: fromCents(sum.collected),
      writtenOff: fromCents(sum.writtenOff),
      outstanding: fromCents(sum.outstanding),
    }));

  rows.sort(
    (left, right) =>
      right.issuedOn.getTime() - left.issuedOn.getTime() || left.id.localeCompare(right.id),
  );

  return { summaries, documents: rows };
}

export type CostEntryDrillRow = {
  entryId: string | null;
  periodStart: Date;
  label: string | null;
  source: string;
  actuality: string;
  entryAmount: Decimal;
  share: Decimal;
  wholeEntry: boolean;
};

export type OverheadEntryDrillRow = {
  entryId: string | null;
  periodStart: Date;
  label: string | null;
  source: string;
  actuality: string;
  overheadShare: Decimal;
};

export type ProjectCostSummary = {
  currency: string;
  directCost: Decimal;
  overhead: Decimal;
  contributionMargin: Decimal;
  result: Decimal;
  directEntries: CostEntryDrillRow[];
  overheadEntries: OverheadEntryDrillRow[];
  /** Every overhead cent of the currency over the period (allocated + unallocated). */
  overheadPool: Decimal;
  overheadUnallocated: Decimal;
  /** Revenue basis of the overhead share: project positive revenue / all positive revenue. */
  revenueShareBasis: { projectRevenue: Decimal; eligibleRevenue: Decimal } | null;
};

export type ProjectCostInputs = {
  projectId: string;
  projects: readonly { id: string; name: string }[];
  revenueDocuments: readonly RevenueDocumentInput[];
  costEntries: readonly CostEntryInput[];
};

export type ProjectCostResult = {
  ruleVersion: ProfitabilityRuleVersion;
  costs: ProjectCostSummary[];
};

/** The diagnostics a drill-down row needs, read from optional ledger metadata. */
function entryMeta(entry: CostEntryInput): {
  entryId: string | null;
  label: string | null;
  source: string;
  actuality: string;
} {
  const notes = entry.notes?.trim();
  return {
    entryId: entry.id ?? null,
    label: notes ? notes : null,
    source: costSourceLabel(entry),
    actuality: costActualityLabel(entry.actuality),
  };
}

/**
 * Direct cost, overhead, margin and result of one project over its whole history up
 * to `asOf`, by profitability rules v1, with the drill-down rows behind each figure.
 */
export function calculateProjectCosts(inputs: ProjectCostInputs, asOf: Date): ProjectCostResult {
  const entries = inputs.costEntries.map((entry) => ({
    ...entry,
    currency: entry.currency.trim(),
  }));
  const documents = inputs.revenueDocuments.map((document) => ({
    ...document,
    currency: document.currency.trim(),
  }));

  const lifetimeStart = new Date(Date.UTC(1970, 0, 1));
  const profitability = calculateProfitability(
    { projects: inputs.projects, revenueDocuments: documents, costEntries: entries },
    { from: lifetimeStart, to: asOf },
    "v1",
  );

  const projectRows = profitability.projects.filter((row) => row.projectId === inputs.projectId);
  const currencySummaries = new Map(
    profitability.currencies.map((row) => [row.currency, row]),
  );

  const costs: ProjectCostSummary[] = projectRows.map((row) => {
    const directEntries: CostEntryDrillRow[] = [];
    const overheadEntries: OverheadEntryDrillRow[] = [];

    for (const entry of entries) {
      if (entry.currency !== row.currency || entry.periodStart > asOf) continue;
      let directCents = ZERO;
      let overheadCents = ZERO;
      for (const [projectId, cents] of attributeCostEntry(entry)) {
        if (projectId === inputs.projectId) directCents += cents;
        else if (projectId === null) overheadCents += cents;
      }

      if (directCents !== ZERO) {
        const totalCents = toCents(entry.amount);
        directEntries.push({
          ...entryMeta(entry),
          periodStart: entry.periodStart,
          entryAmount: fromCents(totalCents),
          share: fromCents(directCents),
          wholeEntry: directCents === totalCents,
        });
      }
      if (overheadCents !== ZERO) {
        overheadEntries.push({
          ...entryMeta(entry),
          periodStart: entry.periodStart,
          overheadShare: fromCents(overheadCents),
        });
      }
    }

    const byDayThenId = (
      left: { periodStart: Date; entryId: string | null },
      right: { periodStart: Date; entryId: string | null },
    ) =>
      right.periodStart.getTime() - left.periodStart.getTime() ||
      (left.entryId ?? "").localeCompare(right.entryId ?? "");

    const eligibleRevenue = profitability.projects
      .filter((candidate) => candidate.currency === row.currency && candidate.revenue.greaterThan(0))
      .reduce((total, candidate) => total.plus(candidate.revenue), new Decimal(0));
    const summary = currencySummaries.get(row.currency);

    return {
      currency: row.currency,
      directCost: row.directCost,
      overhead: row.overhead,
      contributionMargin: row.contributionMargin,
      result: row.result,
      directEntries: directEntries.sort(byDayThenId),
      overheadEntries: overheadEntries.sort(byDayThenId),
      overheadPool: summary
        ? summary.overheadAllocated.plus(summary.overheadUnallocated)
        : new Decimal(0),
      overheadUnallocated: summary ? summary.overheadUnallocated : new Decimal(0),
      revenueShareBasis:
        eligibleRevenue.greaterThan(0)
          ? {
              projectRevenue: row.revenue.greaterThan(0) ? row.revenue : new Decimal(0),
              eligibleRevenue,
            }
          : null,
    };
  });

  return { ruleVersion: profitability.ruleVersion, costs };
}

export type EstimateVarianceRow = {
  id: string;
  recordedOn: Date;
  rationale: string;
  estimatedRemaining: Decimal;
  /** Direct cost attributed to the project up to the end of the estimate's day. */
  directCostAtEstimate: Decimal;
  /** directCostAtEstimate + estimatedRemaining. */
  impliedTotal: Decimal;
  /** Retained forecast total − impliedTotal; `null` when the forecast total is unknown. */
  variance: Decimal | null;
  /** True for the newest estimate of the currency. */
  latest: boolean;
};

export type EstimateVariance = {
  currency: string;
  /** The forecast total currently retained (computed or overridden); null if unknown. */
  retainedTotal: Decimal | null;
  rows: EstimateVarianceRow[];
};

export type EstimateVarianceInputs = {
  projectId: string;
  estimates: readonly ForecastEstimateInput[];
  costEntries: readonly CostEntryInput[];
  forecast: readonly ProjectForecast[];
};

/** Attributed direct cost of one project and currency with periodStart on or before `day`. */
function directCentsThrough(
  costEntries: readonly CostEntryInput[],
  projectId: string,
  currency: string,
  day: Date,
): bigint {
  let total = ZERO;
  for (const entry of costEntries) {
    if (entry.currency.trim() !== currency || entry.periodStart > day) continue;
    for (const [target, cents] of attributeCostEntry(entry)) {
      if (target === projectId) total += cents;
    }
  }
  return total;
}

/**
 * Estimate variance (M15-03) from the manual remaining-work estimates (M15-02), newest
 * first per currency; `latest` flags the newest record of each currency.
 */
export function calculateEstimateVariance(
  inputs: EstimateVarianceInputs,
  asOf: Date,
): EstimateVariance[] {
  const eligible = inputs.estimates.filter(
    (estimate) => estimate.projectId === inputs.projectId && estimate.recordedOn <= asOf,
  );
  const currencies = [...new Set(eligible.map((estimate) => estimate.currency.trim()))].sort();

  return currencies.map((currency) => {
    const rows = eligible
      .filter((estimate) => estimate.currency.trim() === currency)
      .sort(
        (left, right) =>
          right.recordedOn.getTime() - left.recordedOn.getTime() ||
          right.createdAt.getTime() - left.createdAt.getTime() ||
          left.id.localeCompare(right.id),
      );

    const retainedTotal =
      inputs.forecast.find(
        (row) => row.projectId === inputs.projectId && row.currency === currency,
      )?.total ?? null;
    const retainedCents = retainedTotal === null ? null : toCents(retainedTotal);

    const varianceRows: EstimateVarianceRow[] = rows.map((estimate, index) => {
      const directCents = directCentsThrough(
        inputs.costEntries,
        inputs.projectId,
        currency,
        estimate.recordedOn,
      );
      const estimateCents = toCents(estimate.amount);
      const impliedCents = directCents + estimateCents;
      return {
        id: estimate.id,
        recordedOn: estimate.recordedOn,
        rationale: estimate.rationale,
        estimatedRemaining: fromCents(estimateCents),
        directCostAtEstimate: fromCents(directCents),
        impliedTotal: fromCents(impliedCents),
        variance: retainedCents === null ? null : fromCents(retainedCents - impliedCents),
        latest: index === 0,
      };
    });

    return { currency, retainedTotal, rows: varianceRows };
  });
}
