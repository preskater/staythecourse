/**
 * Shared exact-total reconciliation (M11-02 / M16-02). The implementation lives in
 * `src/lib/reconciliation.ts`; this module keeps the historical import path.
 */

export {
  RECONCILIATION_TOLERANCE,
  reconcileTotals,
  type CurrencyReconciliation,
  type ReconciliationResult,
  type ReconciliationStatus,
} from "@/lib/reconciliation";
