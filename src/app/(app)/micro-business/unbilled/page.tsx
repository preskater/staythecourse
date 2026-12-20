import type Decimal from "decimal.js";
import Link from "next/link";
import {
  Badge,
  Card,
  EmptyState,
  Notice,
  PageHeader,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requireUser } from "@/lib/auth/guard";
import {
  formatDateOnly,
  formatInstant,
  formatMonthLabel,
  parseMonthKey,
  todayDateOnly,
} from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { assertCurrency, formatMoney } from "@/lib/money";
import { hasModule } from "@/modules/catalog/catalog";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import { MAPPING_SELECTOR_LABELS } from "@/modules/micro-business/mapping";
import {
  UNBILLED_ACTION_LABELS,
  UNBILLED_WINDOW_MONTHS,
  unbilledDraftLabel,
  type UnbilledAction,
  type UnbilledFinding,
} from "@/modules/micro-business/unbilled";
import {
  MAX_UNBILLED_PRS,
  UnbilledInputTooLargeError,
} from "@/modules/micro-business/unbilled.repository";
import {
  getUnbilledWork,
  type UnbilledDecisionView,
  type UnbilledWorkView,
} from "@/modules/micro-business/unbilled.service";
import { FindingActions } from "./finding-actions";
import { MicroBusinessTabs } from "../micro-business-tabs";

export const dynamic = "force-dynamic";

/** Exact display: currencies outside the budget list still render honestly, never crash. */
function displayAmount(amount: Decimal, currency: string): string {
  try {
    return formatMoney({ amount, currency: assertCurrency(currency) });
  } catch {
    const code = currency.toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return `${amount.toFixed(2)} ${currency}`;
    try {
      return new Intl.NumberFormat("fr-FR", { style: "currency", currency: code }).format(
        amount.toNumber(),
      );
    } catch {
      return `${amount.toFixed(2)} ${code}`;
    }
  }
}

function monthLabel(monthKey: string): string {
  const { year, month } = parseMonthKey(monthKey);
  return formatMonthLabel(year, month);
}

function invoiceLabel(invoice: { issuedOn: Date; amount: Decimal; currency: string }): string {
  return `${formatDateOnly(invoice.issuedOn)} — ${displayAmount(invoice.amount, invoice.currency)}`;
}

function EvidenceTable({ finding }: { finding: UnbilledFinding }) {
  return (
    <TableShell caption={`Activité fusionnée — ${finding.projectName}, ${monthLabel(finding.monthKey)}`}>
      <thead>
        <tr>
          <th scope="col" className={thClass}>Pull request fusionnée</th>
          <th scope="col" className={thClass}>Fusionnée le</th>
          <th scope="col" className={thClass}>Règle de rattachement</th>
        </tr>
      </thead>
      <tbody>
        {finding.evidence.map((row) => (
          <tr key={row.pullRequestId}>
            <td className={tdClass}>
              <a
                href={row.url}
                target="_blank"
                rel="noreferrer"
                className="font-medium underline underline-offset-2"
              >
                {row.repository}#{row.number}
              </a>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">{row.title}</p>
            </td>
            <td className={tdClass}>{formatDateOnly(row.mergedOn)}</td>
            <td className={tdClass}>
              {MAPPING_SELECTOR_LABELS[row.rule.selector]}
              {row.rule.value ? ` « ${row.rule.value} »` : ""}
            </td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  );
}

const ACTION_TONES: Record<UnbilledAction, "positive" | "neutral" | "warning"> = {
  LINK_INVOICE: "positive",
  DISMISS: "neutral",
  DRAFT_BILLING: "warning",
};

function DecisionSummary({
  decision,
  projectName,
  monthKey,
}: {
  decision: UnbilledDecisionView;
  projectName: string;
  monthKey: string;
}) {
  return (
    <p className="flex flex-col gap-1 text-sm">
      <span className="flex flex-wrap items-center gap-2">
        <Badge tone={ACTION_TONES[decision.action]}>{UNBILLED_ACTION_LABELS[decision.action]}</Badge>
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          le {formatInstant(decision.createdAt)}
        </span>
      </span>
      <span className="text-zinc-600 dark:text-zinc-400">
        {decision.action === "LINK_INVOICE"
          ? decision.invoice
            ? `Facture rattachée : ${invoiceLabel(decision.invoice)}.`
            : "Facture rattachée (introuvable aujourd'hui)."
          : decision.action === "DISMISS"
            ? `Justification : ${decision.reason ?? "—"}`
            : `Suggestion enregistrée : ${unbilledDraftLabel(projectName, monthKey)} — aucune facture n'a été créée.`}
      </span>
    </p>
  );
}

function decisionDetail(decision: UnbilledDecisionView): string {
  if (decision.action === "LINK_INVOICE") {
    return decision.invoice ? invoiceLabel(decision.invoice) : "Facture introuvable";
  }
  if (decision.action === "DISMISS") return decision.reason ?? "—";
  return unbilledDraftLabel(decision.projectName ?? "Projet", decision.periodMonth);
}

function skippedNotice(view: UnbilledWorkView): string | null {
  const parts: string[] = [];
  if (view.skipped.unmapped > 0) {
    parts.push(`${view.skipped.unmapped} non attribuée(s) ou ambiguë(s)`);
  }
  if (view.skipped.nonBillable > 0) {
    parts.push(`${view.skipped.nonBillable} sur un projet non facturable`);
  }
  if (view.skipped.outsideWindow > 0) {
    parts.push(`${view.skipped.outsideWindow} hors fenêtre`);
  }
  if (parts.length === 0) return null;
  return `Pull requests fusionnées ignorées, jamais attribuées par supposition : ${parts.join(", ")}.`;
}

/**
 * « À facturer » — completed merged work that no invoice covers (M15-05).
 *
 * Findings are recomputed on read from merged delivery activity mapped to billable
 * projects (M14-01) and manual invoices of the same calendar month (M10-02). Each
 * action appends a decision; nothing is invoiced, quoted or sent automatically.
 */
export default async function UnbilledPage() {
  const user = await requireUser();

  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const canManage = canManageBusinessRecords(user.workspace.role);
  const asOf = todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE);

  let view: UnbilledWorkView | null = null;
  let tooLarge = false;
  try {
    view = await getUnbilledWork(user, { asOf });
  } catch (error) {
    if (error instanceof UnbilledInputTooLargeError) {
      tooLarge = true;
    } else {
      throw error;
    }
  }

  if (tooLarge) {
    return (
      <>
        <PageHeader
          title="À facturer"
          description="Activité fusionnée des projets facturables qu'aucune facture du mois ne couvre."
        />
        <MicroBusinessTabs current="/micro-business/unbilled" />
        <Notice tone="warning">
          Trop de décisions enregistrées pour lire l&apos;historique en entier : la détection est
          masquée plutôt que partielle.
        </Notice>
      </>
    );
  }

  const work = view!;
  const open = work.findings.filter((finding) => finding.decision === null);
  const handled = work.findings.filter((finding) => finding.decision !== null);
  const invoicesByProject = new Map(work.projectInvoices.map((row) => [row.projectId, row.invoices]));
  const invoiceOptions = (projectId: string) =>
    (invoicesByProject.get(projectId) ?? []).map((invoice) => ({
      id: invoice.id,
      label: invoiceLabel(invoice),
    }));
  const skipped = skippedNotice(work);

  return (
    <>
      <PageHeader
        title="À facturer"
        description={`Activité fusionnée des projets facturables qu'aucune facture du mois ne couvre — mois examinés : ${monthLabel(work.window.fromMonth)} → ${monthLabel(work.window.toMonth)}.`}
      />
      <MicroBusinessTabs current="/micro-business/unbilled" />

      <Notice tone="info">
        Détection sur les {UNBILLED_WINDOW_MONTHS} derniers mois calendaires : pull requests
        fusionnées attribuées à un projet facturable par les règles dépôt → projet (M14-01), et
        qu&apos;aucune facture manuelle du projet émise le même mois calendaire ne couvre. Un avoir
        ne couvre pas ; un projet interne ou non facturable n&apos;est jamais signalé. L&apos;absence
        de facture est un constat sur les données lues, pas une certitude comptable, et rien
        n&apos;est facturé automatiquement.
      </Notice>

      {skipped ? <Notice tone="info">{skipped}</Notice> : null}

      {work.truncated ? (
        <Notice tone="warning">
          Seules les {MAX_UNBILLED_PRS.toLocaleString("fr-FR")} pull requests fusionnées les plus
          récentes ont été lues ; les mois les plus anciens peuvent être incomplets.
        </Notice>
      ) : null}

      <Card
        title="À traiter"
        description="Aucune décision n'a encore été enregistrée pour ces périodes."
      >
        {open.length === 0 ? (
          <EmptyState
            title="Aucune activité fusionnée sans facture rapprochée"
            description="Sur les mois examinés, chaque pull request fusionnée d'un projet facturable est couverte par une facture du mois, ou reste hors périmètre (non attribuée, ambiguë ou non facturable)."
          />
        ) : (
          <div className="flex flex-col gap-6">
            {open.map((finding) => (
              <section key={`${finding.projectId}:${finding.monthKey}`} className="flex flex-col gap-3">
                <h3 className="text-sm font-semibold">
                  {finding.projectName} — {monthLabel(finding.monthKey)}
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Activité fusionnée sans facture rapprochée : aucune facture manuelle du projet
                  émise sur {monthLabel(finding.monthKey)} n&apos;a été trouvée (
                  {finding.evidence.length} pull request
                  {finding.evidence.length > 1 ? "s" : ""} fusionnée
                  {finding.evidence.length > 1 ? "s" : ""}).
                </p>
                <EvidenceTable finding={finding} />
                {canManage ? (
                  <FindingActions
                    projectId={finding.projectId}
                    periodMonth={finding.monthKey}
                    invoices={invoiceOptions(finding.projectId)}
                  />
                ) : (
                  <Notice tone="info">
                    Seuls le propriétaire et les administrateurs de l&apos;espace peuvent rattacher
                    une facture, écarter la période ou enregistrer un brouillon.
                  </Notice>
                )}
              </section>
            ))}
          </div>
        )}
      </Card>

      {handled.length > 0 ? (
        <Card
          title="Traitées"
          description="Périodes sans facture du mois pour lesquelles une décision est enregistrée. La dernière décision enregistrée fait foi ; une nouvelle décision peut la remplacer."
        >
          <div className="flex flex-col gap-6">
            {handled.map((finding) => {
              const decision = work.decisions.find((row) => row.id === finding.decision?.id);
              if (!decision) return null;
              return (
              <section key={`${finding.projectId}:${finding.monthKey}`} className="flex flex-col gap-3">
                <h3 className="text-sm font-semibold">
                  {finding.projectName} — {monthLabel(finding.monthKey)}
                </h3>
                <DecisionSummary
                  decision={decision}
                  projectName={finding.projectName}
                  monthKey={finding.monthKey}
                />
                <EvidenceTable finding={finding} />
                {canManage ? (
                  <details>
                    <summary className="cursor-pointer text-xs underline">
                      Enregistrer une autre décision (la dernière fait foi)
                    </summary>
                    <div className="mt-3">
                      <FindingActions
                        projectId={finding.projectId}
                        periodMonth={finding.monthKey}
                        invoices={invoiceOptions(finding.projectId)}
                      />
                    </div>
                  </details>
                ) : null}
              </section>
              );
            })}
          </div>
        </Card>
      ) : null}

      <Card
        title="Historique des décisions"
        description="Chaque action enregistrée est conservée : rattachement de facture, période écartée avec sa justification, brouillon d'action de facturation."
      >
        {work.decisions.length === 0 ? (
          <EmptyState
            title="Aucune décision enregistrée"
            description="Les rattachements, écarts et brouillons apparaîtront ici, avec leur date."
          />
        ) : (
          <TableShell caption="Historique des décisions sur les périodes fusionnées">
            <thead>
              <tr>
                <th scope="col" className={thClass}>Date</th>
                <th scope="col" className={thClass}>Projet</th>
                <th scope="col" className={thClass}>Mois</th>
                <th scope="col" className={thClass}>Action</th>
                <th scope="col" className={thClass}>Détail</th>
              </tr>
            </thead>
            <tbody>
              {work.decisions.map((decision) => (
                <tr key={decision.id}>
                  <td className={tdClass}>{formatInstant(decision.createdAt)}</td>
                  <td className={tdClass}>{decision.projectName ?? decision.projectId}</td>
                  <td className={tdClass}>{monthLabel(decision.periodMonth)}</td>
                  <td className={tdClass}>{UNBILLED_ACTION_LABELS[decision.action]}</td>
                  <td className={tdClass}>{decisionDetail(decision)}</td>
                </tr>
              ))}
            </tbody>
          </TableShell>
        )}
        <p className="text-xs">
          <Link href="/micro-business/revenue" className="underline">
            Revenus
          </Link>
        </p>
      </Card>
    </>
  );
}
