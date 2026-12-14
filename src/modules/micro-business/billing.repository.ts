import Decimal from "decimal.js";
import { getPrisma } from "@/lib/db";
import type {
  BillingCustomer,
  BillingInvoice,
  BillingPayment,
  BillingRefund,
} from "@/modules/integrations/billing-adapter";

/**
 * Persistence of imported billing-provider records (M16-02).
 *
 * Every list upserts on `(connectionId, externalId)`: a re-run of the same window
 * updates the row it already holds — a status that changed, an invoice later paid — and
 * never adds a duplicate. Invoice lines are replaced as a set so a removed line
 * disappears. These tables are provider snapshots; no row writes to the revenue model
 * (`RevenueDocument` and its movements), which M16-03 links to a project first.
 */

function sourceColumns(source: BillingCustomer["source"]) {
  return {
    provider: source.provider,
    instanceUrl: source.instanceUrl,
    externalId: source.externalId,
    sourceUrl: source.url,
  };
}

export async function upsertBillingCustomers(
  workspaceId: string,
  input: { connectionId: string; records: readonly BillingCustomer[]; fetchedAt: Date },
): Promise<number> {
  if (input.records.length === 0) return 0;
  const prisma = getPrisma();

  await prisma.$transaction(
    input.records.map((record) => {
      const values = {
        name: record.name,
        providerCreatedAt: record.createdAt,
        fetchedAt: input.fetchedAt,
      };
      return prisma.billingCustomer.upsert({
        where: {
          connectionId_externalId: {
            connectionId: input.connectionId,
            externalId: record.source.externalId,
          },
        },
        create: {
          workspaceId,
          connectionId: input.connectionId,
          ...sourceColumns(record.source),
          ...values,
        },
        update: values,
      });
    }),
  );

  return input.records.length;
}

export async function upsertBillingInvoices(
  workspaceId: string,
  input: { connectionId: string; records: readonly BillingInvoice[]; fetchedAt: Date },
): Promise<number> {
  if (input.records.length === 0) return 0;
  const prisma = getPrisma();

  await prisma.$transaction(async (tx) => {
    for (const record of input.records) {
      const values = {
        kind: record.kind,
        creditNoteForExternalId: record.creditNoteForId,
        customerExternalId: record.customerId,
        number: record.number,
        status: record.status,
        currency: record.currency,
        total: new Decimal(record.total),
        tax: record.tax === null ? null : new Decimal(record.tax),
        amountPaid: new Decimal(record.amountPaid),
        amountDue: new Decimal(record.amountDue),
        issuedAt: record.issuedAt,
        dueAt: record.dueAt,
        metadata: { ...record.metadata },
        fetchedAt: input.fetchedAt,
      };
      const saved = await tx.billingInvoice.upsert({
        where: {
          connectionId_externalId: {
            connectionId: input.connectionId,
            externalId: record.source.externalId,
          },
        },
        create: {
          workspaceId,
          connectionId: input.connectionId,
          ...sourceColumns(record.source),
          ...values,
        },
        update: values,
        select: { id: true },
      });

      await tx.billingInvoiceLine.deleteMany({ where: { invoiceId: saved.id } });
      if (record.lines.length > 0) {
        await tx.billingInvoiceLine.createMany({
          data: record.lines.map((line, position) => ({
            invoiceId: saved.id,
            position,
            externalId: line.externalId,
            description: line.description,
            quantity: line.quantity === null ? null : new Decimal(line.quantity),
            amount: new Decimal(line.amount),
            periodStart: line.periodStart,
            periodEnd: line.periodEnd,
          })),
        });
      }
    }
  });

  return input.records.length;
}

export async function upsertBillingPayments(
  workspaceId: string,
  input: { connectionId: string; records: readonly BillingPayment[]; fetchedAt: Date },
): Promise<number> {
  if (input.records.length === 0) return 0;
  const prisma = getPrisma();

  await prisma.$transaction(
    input.records.map((record) => {
      const values = {
        invoiceExternalId: record.invoiceId,
        customerExternalId: record.customerId,
        status: record.status,
        amount: new Decimal(record.amount),
        currency: record.currency,
        providerCreatedAt: record.createdAt,
        fetchedAt: input.fetchedAt,
      };
      return prisma.billingPayment.upsert({
        where: {
          connectionId_externalId: {
            connectionId: input.connectionId,
            externalId: record.source.externalId,
          },
        },
        create: {
          workspaceId,
          connectionId: input.connectionId,
          ...sourceColumns(record.source),
          ...values,
        },
        update: values,
      });
    }),
  );

  return input.records.length;
}

export async function upsertBillingRefunds(
  workspaceId: string,
  input: { connectionId: string; records: readonly BillingRefund[]; fetchedAt: Date },
): Promise<number> {
  if (input.records.length === 0) return 0;
  const prisma = getPrisma();

  await prisma.$transaction(
    input.records.map((record) => {
      const values = {
        paymentExternalId: record.paymentId,
        invoiceExternalId: record.invoiceId,
        status: record.status,
        amount: new Decimal(record.amount),
        currency: record.currency,
        providerCreatedAt: record.createdAt,
        fetchedAt: input.fetchedAt,
      };
      return prisma.billingRefund.upsert({
        where: {
          connectionId_externalId: {
            connectionId: input.connectionId,
            externalId: record.source.externalId,
          },
        },
        create: {
          workspaceId,
          connectionId: input.connectionId,
          ...sourceColumns(record.source),
          ...values,
        },
        update: values,
      });
    }),
  );

  return input.records.length;
}

/**
 * Stored cash movement per currency for `[start, end)`: succeeded payments minus
 * succeeded refunds, by the provider's creation instant. The imported side of the
 * reconciliation; sums are exact decimals computed by PostgreSQL.
 */
export async function sumBillingCash(
  workspaceId: string,
  input: { connectionId: string; start: Date; end: Date },
): Promise<Map<string, Decimal>> {
  const prisma = getPrisma();
  const [payments, refunds] = await Promise.all([
    prisma.billingPayment.groupBy({
      by: ["currency"],
      where: {
        workspaceId,
        connectionId: input.connectionId,
        status: "SUCCEEDED",
        providerCreatedAt: { gte: input.start, lt: input.end },
      },
      _sum: { amount: true },
    }),
    prisma.billingRefund.groupBy({
      by: ["currency"],
      where: {
        workspaceId,
        connectionId: input.connectionId,
        status: "SUCCEEDED",
        providerCreatedAt: { gte: input.start, lt: input.end },
      },
      _sum: { amount: true },
    }),
  ]);

  const totals = new Map<string, Decimal>();
  for (const row of payments) {
    totals.set(
      row.currency,
      (totals.get(row.currency) ?? new Decimal(0)).plus(
        new Decimal(row._sum.amount?.toString() ?? "0"),
      ),
    );
  }
  for (const row of refunds) {
    totals.set(
      row.currency,
      (totals.get(row.currency) ?? new Decimal(0)).minus(
        new Decimal(row._sum.amount?.toString() ?? "0"),
      ),
    );
  }
  return totals;
}
