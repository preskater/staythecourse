import Decimal from "decimal.js";
import { getPrisma } from "@/lib/db";
import { dateOnlyInTimeZone, toDateOnlyString } from "@/lib/dates";
import { daysBetween, type CashForecastData, type ForecastReceivable, type ForecastSignedQuote } from "./cash-forecast";
import { quoteTotalTTCCents } from "./quotes";
import { statementOf } from "./revenue";
import { listBusinessExpenses, listQuotes, listRevenueDocuments } from "./repository";

/**
 * Loads the workspace-scoped inputs of the cash forecast (M16-04): outstanding manual
 * invoices, imported OPEN invoices, accepted quotes, recurring business expenses and
 * the observed payment-delay history. Pure computation lives in `cash-forecast.ts`.
 */

type ImportedInvoiceRow = {
  id: string;
  externalId: string;
  number: string | null;
  currency: string;
  amountDue: Decimal | string | number;
  dueAt: Date | null;
};

export async function loadCashForecastData(
  workspaceId: string,
  options: { asOf: Date; timeZone: string },
): Promise<CashForecastData> {
  const prisma = getPrisma();
  const [documents, quotes, expenses, importedRows] = await Promise.all([
    listRevenueDocuments(workspaceId),
    listQuotes(workspaceId),
    listBusinessExpenses(workspaceId),
    prisma.billingInvoice.findMany({
      where: { workspaceId, kind: "INVOICE", status: "OPEN" },
      select: {
        id: true,
        externalId: true,
        number: true,
        currency: true,
        amountDue: true,
        dueAt: true,
      },
      orderBy: [{ externalId: "asc" }],
    }) as Promise<ImportedInvoiceRow[]>,
  ]);

  const receivables: ForecastReceivable[] = [];
  const historyDelays: number[] = [];

  for (const document of documents) {
    if (document.kind !== "INVOICE") continue;
    const statement = statementOf(document, options.asOf);

    if (statement.outstanding.greaterThan(0)) {
      const client = document.clientName ? ` — ${document.clientName}` : "";
      receivables.push({
        id: document.id,
        source: "MANUAL",
        label: `Facture ${document.projectName}${client} du ${toDateOnlyString(document.issuedOn)}`,
        amount: statement.outstanding,
        currency: document.currency,
        dueDay: document.dueOn,
      });
    }

    // Only invoices settled in full by payments measure a delay; written-off or
    // partially paid ones would distort the mean.
    if (
      document.dueOn !== null &&
      document.payments.length > 0 &&
      statement.writtenOff.isZero() &&
      statement.netIssued.greaterThan(0) &&
      statement.paid.greaterThanOrEqualTo(statement.netIssued)
    ) {
      const lastPaidOn = document.payments.reduce(
        (latest, payment) => (payment.paidOn.getTime() > latest.getTime() ? payment.paidOn : latest),
        document.payments[0].paidOn,
      );
      historyDelays.push(Math.max(0, daysBetween(lastPaidOn, document.dueOn)));
    }
  }

  for (const row of importedRows) {
    const amount = new Decimal(row.amountDue.toString());
    if (!amount.greaterThan(0)) continue;
    receivables.push({
      id: row.id,
      source: "IMPORTED",
      label: `Facture importée ${row.number ?? row.externalId}`,
      amount,
      currency: row.currency.toUpperCase(),
      dueDay: row.dueAt ? dateOnlyInTimeZone(row.dueAt, options.timeZone) : null,
    });
  }

  const signedQuotes: ForecastSignedQuote[] = [];
  for (const quote of quotes) {
    if (quote.status !== "ACCEPTE") continue;
    const cents = quoteTotalTTCCents(quote);
    if (cents <= 0) continue;
    signedQuotes.push({
      id: quote.id,
      label: `Devis ${quote.number} — ${quote.clientSnapshot.name}`,
      amount: new Decimal(cents).div(100),
      currency: quote.currency,
      issueDay: quote.issueDate,
    });
  }

  receivables.sort(
    (left, right) =>
      left.currency.localeCompare(right.currency) ||
      left.label.localeCompare(right.label, "fr") ||
      left.id.localeCompare(right.id),
  );
  signedQuotes.sort(
    (left, right) =>
      left.currency.localeCompare(right.currency) ||
      left.label.localeCompare(right.label, "fr") ||
      left.id.localeCompare(right.id),
  );
  historyDelays.sort((left, right) => left - right);

  return {
    asOf: options.asOf,
    receivables,
    signedQuotes,
    businessExpenses: expenses,
    historyDelays,
  };
}
