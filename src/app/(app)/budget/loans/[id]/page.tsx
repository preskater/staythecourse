import type Decimal from "decimal.js";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import {
  Badge,
  Card,
  EmptyState,
  Notice,
  PageHeader,
  StatCard,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requireUser } from "@/lib/auth/guard";
import { formatDateOnly } from "@/lib/dates";
import { formatMoney, type Currency } from "@/lib/money";
import { hasModule } from "@/modules/catalog/catalog";
import { viewerOf } from "@/modules/identity/scope";
import {
  LOAN_INSURANCE_MODE_LABELS,
  LOAN_PURPOSE_LABELS,
  type LoanSummary,
} from "@/modules/loans/domain";
import {
  LOAN_PAYMENT_STATUS_LABELS,
  PAYMENT_CANDIDATE_WINDOW_DAYS,
  type LoanPaymentLink,
  type LoanPaymentStatus,
} from "@/modules/loans/reimbursement";
import { readLoanDetail, suggestPaymentCandidates } from "@/modules/loans/service";
import { LinkPaymentButton, UnlinkPaymentButton } from "./payment-buttons";

export const dynamic = "force-dynamic";

const RATE_FORMAT = new Intl.NumberFormat("fr-FR", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 4,
});

function formatRate(rate: Decimal | null): string {
  return rate === null ? "non renseigné" : `${RATE_FORMAT.format(rate.toNumber())} %`;
}

function formatOptionalMoney(amount: Decimal | null, currency: Currency): string {
  return amount === null ? "non renseigné" : formatMoney({ amount, currency });
}

function insuranceLabel(loan: LoanSummary): string {
  if (loan.insuranceMode === null) {
    return "non renseigné";
  }

  const mode = LOAN_INSURANCE_MODE_LABELS[loan.insuranceMode];

  switch (loan.insuranceMode) {
    case "NONE":
      return "Aucune";
    case "FIXED_MONTHLY":
      return loan.insuranceMonthlyAmount === null
        ? `${mode} — non renseigné`
        : `${formatMoney({ amount: loan.insuranceMonthlyAmount, currency: loan.currency })} / mois`;
    case "RATE_OF_PRINCIPAL":
      return `${formatRate(loan.insuranceRate)} du capital`;
    case "RATE_OF_BALANCE":
      return `${formatRate(loan.insuranceRate)} du solde`;
  }
}

const STATUS_TONES: Record<
  LoanPaymentStatus,
  "positive" | "warning" | "negative" | "neutral"
> = {
  PAID: "positive",
  PARTIAL: "warning",
  OVERPAID: "warning",
  MISSING: "negative",
  UPCOMING: "neutral",
};

function DetailItem({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
        {label}
      </dt>
      <dd className="mt-0.5 text-sm">{children}</dd>
    </div>
  );
}

function LinkedTransaction({
  loanId,
  link,
  readOnly,
}: {
  loanId: string;
  link: LoanPaymentLink;
  readOnly: boolean;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="font-medium">{link.transaction.label}</span>
      <span className="text-xs text-zinc-500 dark:text-zinc-400">
        {formatDateOnly(link.transaction.operationDate)}
        {link.transaction.accountName ? ` · ${link.transaction.accountName}` : ""}
        {link.transaction.type === "TRANSFER" ? " · virement" : ""}
      </span>
      <span className="text-xs tabular-nums">
        {formatMoney({
          amount: link.transaction.amount,
          currency: link.transaction.currency,
        })}
      </span>
      {readOnly ? null : <UnlinkPaymentButton loanId={loanId} paymentId={link.id} />}
    </div>
  );
}

/**
 * Loan detail and reimbursement reconciliation (M21-03).
 *
 * The page is read-only except for linking and detaching budget transactions: it
 * never creates, edits or deletes a transaction. The loan is re-read inside the
 * session's workspace, and links only include transactions the member may read. A
 * missing or invalid term names itself instead of turning into a zero.
 */
export default async function LoanDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const user = await requireUser();

  if (!hasModule(user.workspace, "budget")) {
    return <ModuleDisabled moduleKey="budget" workspace={user.workspace} />;
  }

  const viewer = viewerOf(user);
  const detail = await readLoanDetail({ viewer, loanId: id });
  if (!detail) {
    notFound();
  }

  const { loan, schedule, reimbursement, links } = detail;
  const readOnly = loan.archived;
  const detailHref = `/budget/loans/${encodeURIComponent(loan.id)}`;

  // `?link=` and `?transfers=` are filters/identifiers to look up, never authorisations.
  const rawLink = typeof query.link === "string" ? query.link : null;
  const requestedIndex =
    rawLink !== null && /^\d+$/.test(rawLink) ? Number(rawLink) : null;
  const includeTransfers = query.transfers === "1";
  const pickerPeriod =
    reimbursement && requestedIndex !== null
      ? (reimbursement.periods.find((period) => period.index === requestedIndex) ?? null)
      : null;
  const candidates =
    pickerPeriod && !readOnly
      ? await suggestPaymentCandidates({
          viewer,
          loan,
          period: pickerPeriod,
          links,
          includeTransfers,
        })
      : [];

  const unassignedLinks = reimbursement ? reimbursement.unassignedLinks : links;

  return (
    <>
      <PageHeader
        title={loan.label}
        description={`${LOAN_PURPOSE_LABELS[loan.purpose]} · ${loan.lender ?? "prêteur non renseigné"} · ${loan.currency}${readOnly ? " · Archivé (lecture seule)" : ""}`}
        actions={
          <>
            {schedule.ok ? (
              <a
                href={`/api/export/loans/${encodeURIComponent(loan.id)}`}
                download
                className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                Exporter l&apos;échéancier (CSV)
              </a>
            ) : null}
            <Link
              href="/budget?tab=loans"
              className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              Retour aux prêts
            </Link>
            {readOnly ? null : (
              <Link
                href={`/budget?tab=loans&editLoan=${encodeURIComponent(loan.id)}`}
                className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                Modifier le prêt
              </Link>
            )}
          </>
        }
      />

      {readOnly ? (
        <Notice tone="warning">
          Prêt archivé : sa fiche, son échéancier et ses paiements rattachés restent
          consultables, mais aucun rattachement ni détachement n&apos;est possible tant
          qu&apos;il n&apos;est pas restauré.
        </Notice>
      ) : null}

      <Card title="Conditions du prêt">
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <DetailItem label="Capital initial">
            {formatMoney({ amount: loan.initialPrincipal, currency: loan.currency })}
          </DetailItem>
          <DetailItem label="Taux annuel">{formatRate(loan.annualRate)}</DetailItem>
          <DetailItem label="Durée">
            {loan.termMonths === null ? "non renseigné" : `${loan.termMonths} mois`}
            {loan.interestOnlyMonths > 0
              ? ` (dont ${loan.interestOnlyMonths} mois de différé)`
              : ""}
          </DetailItem>
          <DetailItem label="Première échéance">
            {loan.firstDueDate ? formatDateOnly(loan.firstDueDate) : "non renseigné"}
          </DetailItem>
          <DetailItem label="Assurance">{insuranceLabel(loan)}</DetailItem>
          <DetailItem label="Frais de dossier">
            {formatOptionalMoney(loan.fees, loan.currency)}
          </DetailItem>
          <DetailItem label="Jour de paiement">
            {loan.paymentDay !== null
              ? `le ${loan.paymentDay}`
              : loan.firstDueDate
                ? "déduit de la première échéance"
                : "non renseigné"}
          </DetailItem>
          <DetailItem label="Solde relevé saisi">
            {loan.outstandingBalance === null
              ? "non renseigné"
              : `${formatMoney({ amount: loan.outstandingBalance, currency: loan.currency })}${
                  loan.balanceAsOf ? ` au ${formatDateOnly(loan.balanceAsOf)}` : ""
                }`}
          </DetailItem>
        </dl>
      </Card>

      {!schedule.ok ? (
        <>
          <Notice tone="warning">
            {schedule.reason === "MISSING_TERMS"
              ? `Échéancier non calculable : renseignez ${schedule.missing.join(", ")}. Aucun montant attendu ni statut n'est inventé.`
              : `Échéancier non calculable : ${schedule.message}`}
          </Notice>

          <Card
            title="Paiements rattachés"
            description="Sans échéancier calculable, aucun paiement ne peut être rattaché à une échéance précise ; les liens existants restent visibles et détachables."
          >
            {links.length === 0 ? (
              <EmptyState
                title="Aucun paiement rattaché"
                description="Aucune transaction du budget n'est liée à ce prêt."
              />
            ) : (
              <TableShell caption="Paiements rattachés au prêt">
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>
                      Transaction
                    </th>
                    <th scope="col" className={thClass}>
                      Statut
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {links.map((link) => (
                    <tr key={link.id}>
                      <td className={tdClass}>
                        <LinkedTransaction loanId={loan.id} link={link} readOnly={readOnly} />
                      </td>
                      <td className={`${tdClass} text-zinc-500 dark:text-zinc-400`}>
                        {link.periodIndex === null
                          ? "échéance non précisée"
                          : `échéance n°${link.periodIndex + 1} hors échéancier`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>
        </>
      ) : (
        reimbursement && (
          <>
            <Card
              title="Solde du capital"
              description="Deux soldes sont affichés côte à côte et ne sont jamais fusionnés : le solde calculé et le relevé saisi à la main. Un rattachement ne modifie jamais le relevé."
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <StatCard
                  label="Solde calculé"
                  value={formatMoney({
                    amount: reimbursement.outstanding.computed,
                    currency: loan.currency,
                  })}
                  hint="Capital initial moins le capital remboursé par les paiements rattachés."
                />
                <StatCard
                  label="Solde relevé"
                  value={formatOptionalMoney(reimbursement.outstanding.recorded, loan.currency)}
                  hint={
                    reimbursement.outstanding.balanceAsOf
                      ? `Relevé au ${formatDateOnly(reimbursement.outstanding.balanceAsOf)}`
                      : "Aucun relevé enregistré"
                  }
                />
              </div>
              {reimbursement.outstanding.discrepancy === null ? (
                <p className="mt-3 text-sm text-zinc-600 dark:text-zinc-400">
                  Aucun solde relevé n&apos;est enregistré : l&apos;écart entre les deux
                  soldes n&apos;est pas calculable.
                </p>
              ) : reimbursement.outstanding.discrepancy.isZero() ? (
                <p className="mt-3 text-sm text-zinc-600 dark:text-zinc-400">
                  Les deux soldes concordent au centime.
                </p>
              ) : (
                <p className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                  <Badge tone="warning">Écart</Badge>
                  <span>
                    Solde calculé − solde relevé :{" "}
                    <span className="font-medium tabular-nums">
                      {formatMoney({
                        amount: reimbursement.outstanding.discrepancy,
                        currency: loan.currency,
                      })}
                    </span>
                  </span>
                </p>
              )}
            </Card>

            <Card
              title="Totaux du prêt"
              description="Sommes des échéances rattachées à une transaction, dans la devise du prêt. Une échéance partielle est imputée aux intérêts, puis à l'assurance, puis au capital. Le trop-perçu est affiché par échéance et n'est jamais reporté sur les échéances suivantes."
            >
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <StatCard
                  label="Capital remboursé"
                  value={formatMoney({
                    amount: reimbursement.totals.principalReimbursed,
                    currency: loan.currency,
                  })}
                />
                <StatCard
                  label="Intérêts payés"
                  value={formatMoney({
                    amount: reimbursement.totals.interestPaid,
                    currency: loan.currency,
                  })}
                />
                <StatCard
                  label="Assurance payée"
                  value={formatMoney({
                    amount: reimbursement.totals.insurancePaid,
                    currency: loan.currency,
                  })}
                />
                <StatCard
                  label="Reste à payer (capital)"
                  value={formatMoney({
                    amount: reimbursement.totals.remainingToPay,
                    currency: loan.currency,
                  })}
                />
              </div>
            </Card>

            {pickerPeriod && !readOnly ? (
              <Card
                id="picker"
                title={`Rattacher un paiement à l'échéance n°${pickerPeriod.index + 1}`}
                description={`Échéance du ${formatDateOnly(pickerPeriod.dueDate)} · montant attendu ${formatMoney({
                  amount: pickerPeriod.expected.totalPayment,
                  currency: loan.currency,
                })}. Aucune transaction n'est rattachée automatiquement : chaque suggestion doit être confirmée.`}
                actions={
                  <Link
                    href={detailHref}
                    className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  >
                    Fermer
                  </Link>
                }
              >
                <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-400">
                  {includeTransfers ? (
                    <Link
                      href={`${detailHref}?link=${pickerPeriod.index}`}
                      className="underline"
                    >
                      Masquer les virements entre comptes
                    </Link>
                  ) : (
                    <Link
                      href={`${detailHref}?link=${pickerPeriod.index}&transfers=1`}
                      className="underline"
                    >
                      Inclure les virements entre comptes
                    </Link>
                  )}{" "}
                  — les virements entre comptes sont exclus des suggestions par défaut ;
                  demandez-les explicitement si le prêt est payé depuis un compte joint.
                </p>

                {candidates.length === 0 ? (
                  <EmptyState
                    title="Aucune transaction suggérée"
                    description={`Aucune sortie en ${loan.currency} dans les ${PAYMENT_CANDIDATE_WINDOW_DAYS} jours autour de l'échéance n'est disponible${
                      includeTransfers ? "" : " (les virements entre comptes sont exclus)"
                    }.`}
                  />
                ) : (
                  <TableShell caption="Transactions suggérées pour l'échéance">
                    <thead>
                      <tr>
                        <th scope="col" className={thClass}>
                          Date
                        </th>
                        <th scope="col" className={thClass}>
                          Libellé
                        </th>
                        <th scope="col" className={thClass}>
                          Compte
                        </th>
                        <th scope="col" className={thClass}>
                          Montant
                        </th>
                        <th scope="col" className={thClass}>
                          Action
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {candidates.map((candidate) => (
                        <tr key={candidate.id}>
                          <td className={tdClass}>
                            {formatDateOnly(candidate.operationDate)}
                          </td>
                          <td className={tdClass}>
                            {candidate.label}
                            {candidate.type === "TRANSFER" ? (
                              <Badge tone="warning">Virement</Badge>
                            ) : null}
                          </td>
                          <td className={tdClass}>{candidate.accountName ?? "compte inconnu"}</td>
                          <td className={`${tdClass} tabular-nums`}>
                            {formatMoney({
                              amount: candidate.amount,
                              currency: candidate.currency,
                            })}
                          </td>
                          <td className={tdClass}>
                            <LinkPaymentButton
                              loanId={loan.id}
                              transactionId={candidate.id}
                              periodIndex={pickerPeriod.index}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </TableShell>
                )}
              </Card>
            ) : null}

            {links.length === 0 ? (
              <Notice tone="info">
                Aucun paiement rattaché pour l&apos;instant : chaque échéance affiche son
                montant attendu et son statut, et le capital remboursé reste à zéro.
              </Notice>
            ) : null}

            <Card
              title="Échéancier"
              description="Chaque ligne est une échéance du moteur d'amortissement. Les montants sont dans la devise du prêt ; les transactions rattachées gardent leur signe (une sortie est négative)."
            >
              <TableShell caption={`Échéancier du prêt ${loan.label}`}>
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>
                      Échéance
                    </th>
                    <th scope="col" className={thClass}>
                      Date
                    </th>
                    <th scope="col" className={thClass}>
                      Capital
                    </th>
                    <th scope="col" className={thClass}>
                      Intérêts
                    </th>
                    <th scope="col" className={thClass}>
                      Assurance
                    </th>
                    <th scope="col" className={thClass}>
                      Total attendu
                    </th>
                    <th scope="col" className={thClass}>
                      Paiements rattachés
                    </th>
                    <th scope="col" className={thClass}>
                      Statut
                    </th>
                    {readOnly ? null : (
                      <th scope="col" className={thClass}>
                        Action
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {reimbursement.periods.map((period) => (
                    <tr key={period.index}>
                      <td className={tdClass}>
                        <span className="font-medium">n°{period.index + 1}</span>
                        {period.interestOnly ? (
                          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                            Différé
                          </span>
                        ) : null}
                      </td>
                      <td className={tdClass}>{formatDateOnly(period.dueDate)}</td>
                      <td className={`${tdClass} tabular-nums`}>
                        {formatMoney({
                          amount: period.expected.principal,
                          currency: loan.currency,
                        })}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {formatMoney({
                          amount: period.expected.interest,
                          currency: loan.currency,
                        })}
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {formatMoney({
                          amount: period.expected.insurance,
                          currency: loan.currency,
                        })}
                      </td>
                      <td className={`${tdClass} tabular-nums font-medium`}>
                        {formatMoney({
                          amount: period.expected.totalPayment,
                          currency: loan.currency,
                        })}
                      </td>
                      <td className={tdClass}>
                        {period.links.length === 0 ? (
                          <span className="text-zinc-500 dark:text-zinc-400">
                            aucun paiement rattaché
                          </span>
                        ) : (
                          <div className="flex flex-col gap-2">
                            {period.links.map((link) => (
                              <LinkedTransaction
                                key={link.id}
                                loanId={loan.id}
                                link={link}
                                readOnly={readOnly}
                              />
                            ))}
                          </div>
                        )}
                        {period.excess.greaterThan(0) ? (
                          <span className="mt-1 block text-xs text-amber-700 dark:text-amber-300">
                            Trop-perçu :{" "}
                            {formatMoney({ amount: period.excess, currency: loan.currency })}
                          </span>
                        ) : null}
                      </td>
                      <td className={tdClass}>
                        <Badge tone={STATUS_TONES[period.status]}>
                          {LOAN_PAYMENT_STATUS_LABELS[period.status]}
                        </Badge>
                      </td>
                      {readOnly ? null : (
                        <td className={tdClass}>
                          {pickerPeriod?.index === period.index ? (
                            <Link
                              href={detailHref}
                              className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                            >
                              Fermer
                            </Link>
                          ) : (
                            <Link
                              href={`${detailHref}?link=${period.index}`}
                              className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                            >
                              Rattacher un paiement
                            </Link>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            </Card>

            {unassignedLinks.length > 0 ? (
              <Card
                title="Paiements rattachés hors échéance"
                description="Ces liens ne correspondent à aucune échéance de l'échéancier actuel (échéance non précisée, hors durée, ou devise différente après modification du prêt). Ils ne comptent ni dans les statuts ni dans les totaux, mais restent détachables."
              >
                <TableShell caption="Paiements rattachés hors échéance">
                  <thead>
                    <tr>
                      <th scope="col" className={thClass}>
                        Transaction
                      </th>
                      <th scope="col" className={thClass}>
                        Statut
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {unassignedLinks.map((link) => (
                      <tr key={link.id}>
                        <td className={tdClass}>
                          <LinkedTransaction loanId={loan.id} link={link} readOnly={readOnly} />
                        </td>
                        <td className={`${tdClass} text-zinc-500 dark:text-zinc-400`}>
                          hors échéance
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </TableShell>
              </Card>
            ) : null}
          </>
        )
      )}
    </>
  );
}
