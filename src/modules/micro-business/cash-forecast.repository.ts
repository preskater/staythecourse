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
  connectionId: string;
  externalId: string;
  number: string | null;
  currency: string;
  amountDue: Decimal | string | number;
  dueAt: Date | null;
  customerExternalId: string | null;
  project: { clientId: string | null; client: { name: string } | null } | null;
};

function normalizedNameKey(name: string): string {
  return `name:${name.trim().replace(/\s+/g, " ").toLocaleLowerCase("fr")}`;
}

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
        connectionId: true,
        externalId: true,
        number: true,
        currency: true,
        amountDue: true,
        dueAt: true,
        customerExternalId: true,
        project: { select: { clientId: true, client: { select: { name: true } } } },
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
        clientKey: document.clientId
          ? `client:${document.clientId}`
          : document.clientName
            ? normalizedNameKey(document.clientName)
            : null,
        clientName: document.clientName,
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

  const importedWithAmount = importedRows
    .map((row) => ({ row, amount: new Decimal(row.amountDue.toString()) }))
    .filter(({ amount }) => amount.greaterThan(0));

  const pendingCustomerRows = importedWithAmount.filter(
    ({ row }) => !row.project?.clientId && row.customerExternalId,
  );
  let customerNames = new Map<string, string | null>();
  if (pendingCustomerRows.length > 0) {
    const customerRows = await prisma.billingCustomer.findMany({
      where: {
        workspaceId,
        connectionId: { in: [...new Set(pendingCustomerRows.map(({ row }) => row.connectionId))] },
        externalId: {
          in: [...new Set(pendingCustomerRows.map(({ row }) => row.customerExternalId as string))],
        },
      },
      select: { connectionId: true, externalId: true, name: true },
    });
    customerNames = new Map(
      customerRows.map((customer) => [
        `${customer.connectionId}|${customer.externalId}`,
        customer.name,
      ]),
    );
  }

  for (const { row, amount } of importedWithAmount) {
    let clientKey: string | null = null;
    let clientName: string | null = null;
    if (row.project?.clientId) {
      clientKey = `client:${row.project.clientId}`;
      clientName = row.project.client?.name ?? null;
    } else if (row.customerExternalId) {
      clientKey = `customer:${row.connectionId}:${row.customerExternalId}`;
      clientName =
        customerNames.get(`${row.connectionId}|${row.customerExternalId}`) ?? null;
    } else if (row.project?.client?.name) {
      clientKey = normalizedNameKey(row.project.client.name);
      clientName = row.project.client.name;
    }
    receivables.push({
      id: row.id,
      source: "IMPORTED",
      label: `Facture importée ${row.number ?? row.externalId}`,
      amount,
      currency: row.currency.toUpperCase(),
      dueDay: row.dueAt ? dateOnlyInTimeZone(row.dueAt, options.timeZone) : null,
      clientKey,
      clientName,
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
