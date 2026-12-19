import Decimal from "decimal.js";
import { reconcileTotals, type ReconciliationResult } from "@/lib/reconciliation";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import type { ModuleSkipReason } from "@/modules/catalog/entitlements";
import { readWorkspaceModuleAvailability } from "@/modules/catalog/repository";
import { ProviderError } from "@/modules/integrations/adapter";
import type {
  BillingPageOutcome,
  BillingPageRequest,
  BillingProvider,
  BillingProviderAdapter,
} from "@/modules/integrations/billing-adapter";
import { listStripeWindowTotals, stripeAdapter } from "@/modules/integrations/stripe";
import { recordBillingSync } from "./billing-connections.repository";
import { applyBillingInvoiceMatches } from "./billing-matching.repository";
import {
  sumBillingCash,
  upsertBillingCustomers,
  upsertBillingInvoices,
  upsertBillingPayments,
  upsertBillingRefunds,
} from "./billing.repository";

/**
 * Imports one window of a billing provider's customers, invoices (with all lines),
 * payments and refunds (M16-02), server-side only.
 *
 * 1. reads the four listings, each bounded by `maxPages` and resumable through its own
 *    cursor;
 * 2. upserts them on `(connectionId, externalId)`, so a re-run updates and never
 *    duplicates; invoice lines are replaced as a set;
 * 3. when payments and refunds were fully read, compares the **stored** succeeded
 *    payments minus succeeded refunds of the window with the provider's balance-
 *    transaction totals for the same window (see `listStripeWindowTotals`); otherwise
 *    the reconciliation is `INCOMPLETE` — never a guessed zero;
 * 4. records counts and codes only on the connection and in the audit trail, never an
 *    amount, a customer name, a label or the key.
 *
 * Imported records stay in the billing tables: project matching (M16-03) is what links
 * them to the revenue model (`RevenueDocument` and its movements).
 */

export const BILLING_LISTINGS = ["customers", "invoices", "payments", "refunds"] as const;
export type BillingListing = (typeof BILLING_LISTINGS)[number];

export type BillingStop = BillingPageOutcome<unknown>["stoppedBy"];

export type BillingListingResult = {
  imported: number;
  /** Where the next read of this listing resumes; `null` once complete. */
  nextCursor: string | null;
  stoppedBy: BillingStop;
};

export type BillingImportResult = {
  customers: BillingListingResult;
  invoices: BillingListingResult;
  payments: BillingListingResult;
  refunds: BillingListingResult;
  /** Exact matches applied automatically after the upserts (M16-03). */
  matched: { metadataMatched: number; parentMatched: number };
  reconciliation: ReconciliationResult;
  /** Present only when the workspace module is unavailable; no provider call was made. */
  skippedReason?: ModuleSkipReason;
};

export type BillingWindowTotals = {
  totals: Map<string, Decimal>;
  complete: boolean;
};

export type BillingImportDependencies = {
  provider: BillingProvider;
  adapter: Pick<BillingProviderAdapter, "listCustomers" | "listInvoices" | "listPayments" | "listRefunds">;
  windowTotals: (request: Omit<BillingPageRequest, "cursor">) => Promise<BillingWindowTotals>;
  now: () => Date;
};

export type BillingImportInput = {
  workspaceId: string;
  /** Signed-in owner, or `null` for a scheduled job. */
  actorId: string | null;
  connectionId: string;
  /** Restricted key, decrypted server-side for this run only. */
  token: string;
  instanceUrl: string;
  start: Date;
  end: Date;
  /** Resumes a listing; absent or `null` starts it from the first page. */
  cursors?: Partial<Record<BillingListing, string | null>>;
  /** Bounds pages read per listing in this run. */
  maxPages?: number;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
};

const DEFAULTS: Omit<BillingImportDependencies, "now"> = {
  provider: "STRIPE",
  adapter: stripeAdapter,
  windowTotals: listStripeWindowTotals,
};

function safeCode(error: unknown): string {
  return error instanceof ProviderError ? error.code : "INTERNAL";
}

async function markSync(
  workspaceId: string,
  connectionId: string,
  result: { ok: true; at: Date } | { ok: false; errorCode: string; at: Date },
): Promise<void> {
  try {
    await recordBillingSync(workspaceId, connectionId, result);
  } catch {
    // The import result and the audit entry are the source of truth; a connection's
    // last-sync stamp must not turn a completed import into a reported failure.
  }
}

export async function importStripeBilling(
  input: BillingImportInput,
  dependencies: Partial<BillingImportDependencies> = {},
): Promise<BillingImportResult> {
  const availability = await readWorkspaceModuleAvailability(input.workspaceId, "micro-business");
  if (availability !== "AVAILABLE") {
    const emptyListing: BillingListingResult = { imported: 0, nextCursor: null, stoppedBy: null };
    return {
      customers: emptyListing,
      invoices: emptyListing,
      payments: emptyListing,
      refunds: emptyListing,
      matched: { metadataMatched: 0, parentMatched: 0 },
      reconciliation: { status: "INCOMPLETE", currencies: [] },
      skippedReason: availability,
    };
  }

  const { provider, adapter, windowTotals, now } = { ...DEFAULTS, now: () => new Date(), ...dependencies };
  const fetchedAt = now();
  const audit = (outcome: "SUCCESS" | "FAILED", metadata: Record<string, unknown>) =>
    recordAuditEventSafely({
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      action: "billing.sync",
      entityType: "INTEGRATION",
      entityId: input.connectionId,
      outcome,
      metadata: { provider, kind: "billing", ...metadata },
    });

  const request = (listing: BillingListing): BillingPageRequest => ({
    token: input.token,
    instanceUrl: input.instanceUrl,
    fetchImpl: input.fetchImpl,
    start: input.start,
    end: input.end,
    cursor: input.cursors?.[listing] ?? null,
    maxPages: input.maxPages,
  });

  try {
    const customersOutcome = await adapter.listCustomers(request("customers"));
    const customersImported = await upsertBillingCustomers(input.workspaceId, {
      connectionId: input.connectionId,
      records: customersOutcome.records,
      fetchedAt,
    });

    const invoicesOutcome = await adapter.listInvoices(request("invoices"));
    const invoicesImported = await upsertBillingInvoices(input.workspaceId, {
      connectionId: input.connectionId,
      records: invoicesOutcome.records,
      fetchedAt,
    });

    const paymentsOutcome = await adapter.listPayments(request("payments"));
    const paymentsImported = await upsertBillingPayments(input.workspaceId, {
      connectionId: input.connectionId,
      records: paymentsOutcome.records,
      fetchedAt,
    });

    const refundsOutcome = await adapter.listRefunds(request("refunds"));
    const refundsImported = await upsertBillingRefunds(input.workspaceId, {
      connectionId: input.connectionId,
      records: refundsOutcome.records,
      fetchedAt,
    });

    const matched = await applyBillingInvoiceMatches(input.workspaceId);

    let reconciliation: ReconciliationResult = { status: "INCOMPLETE", currencies: [] };
    if (paymentsOutcome.stoppedBy === null && refundsOutcome.stoppedBy === null) {
      const reported = await windowTotals({
        token: input.token,
        instanceUrl: input.instanceUrl,
        fetchImpl: input.fetchImpl,
        start: input.start,
        end: input.end,
        maxPages: input.maxPages,
      });
      const imported = await sumBillingCash(input.workspaceId, {
        connectionId: input.connectionId,
        start: input.start,
        end: input.end,
      });
      reconciliation = reconcileTotals({ imported, provider: reported.totals, complete: reported.complete });
    }

    const result: BillingImportResult = {
      customers: {
        imported: customersImported,
        nextCursor: customersOutcome.nextCursor,
        stoppedBy: customersOutcome.stoppedBy,
      },
      invoices: {
        imported: invoicesImported,
        nextCursor: invoicesOutcome.nextCursor,
        stoppedBy: invoicesOutcome.stoppedBy,
      },
      payments: {
        imported: paymentsImported,
        nextCursor: paymentsOutcome.nextCursor,
        stoppedBy: paymentsOutcome.stoppedBy,
      },
      refunds: {
        imported: refundsImported,
        nextCursor: refundsOutcome.nextCursor,
        stoppedBy: refundsOutcome.stoppedBy,
      },
      matched,
      reconciliation,
    };

    const stoppedBy =
      customersOutcome.stoppedBy ??
      invoicesOutcome.stoppedBy ??
      paymentsOutcome.stoppedBy ??
      refundsOutcome.stoppedBy ??
      null;

    if (stoppedBy === null) {
      await markSync(input.workspaceId, input.connectionId, { ok: true, at: fetchedAt });
    } else {
      await markSync(input.workspaceId, input.connectionId, {
        ok: false,
        errorCode: stoppedBy,
        at: fetchedAt,
      });
    }

    await audit("SUCCESS", {
      customers: customersImported,
      invoices: invoicesImported,
      payments: paymentsImported,
      refunds: refundsImported,
      stoppedBy: stoppedBy ?? "none",
      metadataMatched: matched.metadataMatched,
      parentMatched: matched.parentMatched,
      reconciliation: reconciliation.status,
    });

    return result;
  } catch (error) {
    const code = safeCode(error);
    await markSync(input.workspaceId, input.connectionId, { ok: false, errorCode: code, at: fetchedAt });
    await audit("FAILED", { error: code });
    throw error;
  }
}

