import { ProviderError } from "./adapter";
import {
  BILLING_INVOICE_KINDS,
  BILLING_INVOICE_STATUSES,
  BILLING_PAYMENT_STATUSES,
  BILLING_PROVIDERS,
  BILLING_REFUND_STATUSES,
  type BillingCustomer,
  type BillingInvoice,
  type BillingInvoiceLine,
  type BillingPayment,
  type BillingRefund,
  type BillingSource,
} from "./billing-adapter";

/**
 * Runtime validation of the billing contract (M16-01).
 *
 * An adapter normalises a provider payload and then calls the matching
 * `assertBilling*` helper: anything malformed fails loudly, before a record reaches
 * the synchronisation, instead of silently becoming a missing or zero amount.
 *
 * The primitives are exported so an adapter can validate its own intermediate
 * shapes with the same rules, without copying them.
 */

export const MAGNITUDE = /^\d+(\.\d+)?$/;
export const CURRENCY = /^[A-Z]{3}$/;
/** Provider metadata bounds (Stripe's own limits: 50 keys, 40/500 characters). */
export const METADATA_MAX_KEYS = 50;
export const METADATA_KEY_MAX = 40;
export const METADATA_VALUE_MAX = 500;

export type Loose<T> = Partial<Record<keyof T, unknown>>;

export const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
export const isTextOrNull = (value: unknown) => value === null || isText(value);
export const isMagnitude = (value: unknown) => typeof value === "string" && MAGNITUDE.test(value);
export const isInstant = (value: unknown) => value instanceof Date && !Number.isNaN(value.getTime());
export const isInstantOrNull = (value: unknown) => value === null || isInstant(value);
export const isOneOf = (values: readonly string[], value: unknown) =>
  typeof value === "string" && values.includes(value);
export const isCurrency = (value: unknown) => typeof value === "string" && CURRENCY.test(value);

export function isMetadata(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return (
    entries.length <= METADATA_MAX_KEYS &&
    entries.every(
      ([key, item]) =>
        key.length > 0 &&
        key.length <= METADATA_KEY_MAX &&
        typeof item === "string" &&
        item.length <= METADATA_VALUE_MAX,
    )
  );
}

export function invalid(what: string): ProviderError {
  return new ProviderError("INVALID_RESPONSE", `${what} incomplet ou invalide.`);
}

export function isSource(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const source = value as Loose<BillingSource>;
  return (
    isOneOf(BILLING_PROVIDERS, source.provider) &&
    typeof source.instanceUrl === "string" &&
    isText(source.externalId) &&
    isTextOrNull(source.url)
  );
}

export function assertBillingCustomer(record: Loose<BillingCustomer>): void {
  if (!isSource(record.source) || !isTextOrNull(record.name) || !isInstant(record.createdAt)) {
    throw invalid("Client");
  }
}

export function isLine(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const line = value as Loose<BillingInvoiceLine>;
  return (
    isText(line.externalId) &&
    isTextOrNull(line.description) &&
    (line.quantity === null || isMagnitude(line.quantity)) &&
    isMagnitude(line.amount) &&
    isInstantOrNull(line.periodStart) &&
    isInstantOrNull(line.periodEnd)
  );
}

export function assertBillingInvoice(record: Loose<BillingInvoice>): void {
  if (
    !isSource(record.source) ||
    !isOneOf(BILLING_INVOICE_KINDS, record.kind) ||
    // Only a credit note points at the invoice it reduces.
    (record.kind === "CREDIT_NOTE" ? !isTextOrNull(record.creditNoteForId) : record.creditNoteForId !== null) ||
    !isTextOrNull(record.customerId) ||
    !isTextOrNull(record.number) ||
    !isOneOf(BILLING_INVOICE_STATUSES, record.status) ||
    !isCurrency(record.currency) ||
    !isMagnitude(record.total) ||
    !(record.tax === null || isMagnitude(record.tax)) ||
    !isMagnitude(record.amountPaid) ||
    !isMagnitude(record.amountDue) ||
    !isInstantOrNull(record.issuedAt) ||
    !isInstantOrNull(record.dueAt) ||
    !isMetadata(record.metadata) ||
    !Array.isArray(record.lines) ||
    !record.lines.every(isLine)
  ) {
    throw invalid("Facture");
  }
}

export function assertBillingPayment(record: Loose<BillingPayment>): void {
  if (
    !isSource(record.source) ||
    !isTextOrNull(record.invoiceId) ||
    !isTextOrNull(record.customerId) ||
    !isOneOf(BILLING_PAYMENT_STATUSES, record.status) ||
    !isMagnitude(record.amount) ||
    !isCurrency(record.currency) ||
    !isInstant(record.createdAt)
  ) {
    throw invalid("Paiement");
  }
}

export function assertBillingRefund(record: Loose<BillingRefund>): void {
  if (
    !isSource(record.source) ||
    !isText(record.paymentId) ||
    !isTextOrNull(record.invoiceId) ||
    !isOneOf(BILLING_REFUND_STATUSES, record.status) ||
    !isMagnitude(record.amount) ||
    !isCurrency(record.currency) ||
    !isInstant(record.createdAt)
  ) {
    throw invalid("Remboursement");
  }
}
