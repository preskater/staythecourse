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
import { formatInstant } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { hasModule } from "@/modules/catalog/catalog";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import {
  CONFIDENCE_LABELS,
  SUGGESTION_EVIDENCE_LABELS,
  type SuggestionConfidence,
} from "@/modules/micro-business/billing-matching";
import {
  applyBillingInvoiceMatches,
  readBillingReview,
  type BillingReviewItem,
} from "@/modules/micro-business/billing-matching.repository";
import { MicroBusinessTabs } from "../micro-business-tabs";
import { SuggestionActions } from "./suggestion-actions";

export const dynamic = "force-dynamic";

const KIND_LABELS: Record<BillingReviewItem["kind"], string> = {
  INVOICE: "Facture",
  CREDIT_NOTE: "Avoir",
};

function confidenceTone(confidence: SuggestionConfidence): "positive" | "warning" | "neutral" {
  if (confidence === "HIGH") return "positive";
  if (confidence === "MEDIUM") return "warning";
  return "neutral";
}

function documentCell(invoice: BillingReviewItem) {
  return (
    <td className={tdClass}>
      <Badge>{KIND_LABELS[invoice.kind]}</Badge>
      <span className="ml-2 font-medium">{invoice.number ?? invoice.externalId}</span>
      <span className="block text-xs text-zinc-500 dark:text-zinc-400">
        {invoice.number ? invoice.externalId : null}
        {invoice.sourceUrl ? (
          <a href={invoice.sourceUrl} className="underline" rel="noreferrer" target="_blank">
            {invoice.number ? " · Ouvrir dans Stripe" : "Ouvrir dans Stripe"}
          </a>
        ) : null}
      </span>
    </td>
  );
}

function dateCell(invoice: BillingReviewItem) {
  return (
    <td className={tdClass}>
      {invoice.issuedAt
        ? formatInstant(invoice.issuedAt, { timeZone: publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE })
        : "—"}
    </td>
  );
}

/** « Rapprochement » — imported billing documents and their project matching (M16-03). */
export default async function BillingMatchingPage() {
  const user = await requireUser();
  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const canManage = canManageBusinessRecords(user.workspace.role);
  // Exact metadata and parent-invoice relations are deterministic; applying them here
  // keeps existing invoices matched when a project's billing reference is added later.
  await applyBillingInvoiceMatches(user.workspace.id);
  const review = await readBillingReview(user.workspace.id);
  const total = review.toReview.length + review.matched.length;

  return (
    <>
      <PageHeader
        title="Rapprochement"
        description="Rattacher les factures et avoirs importés à un projet. Une métadonnée Stripe project_ref égale à la référence de facturation du projet rattache la facture exactement ; un avoir suit sa facture. Les autres propositions sont des suggestions classées : rien n'est appliqué sans confirmation."
      />
      <MicroBusinessTabs current="/micro-business/matching" />

      {!canManage ? (
        <Notice tone="info">
          Seuls le propriétaire et les administrateurs de l&apos;espace peuvent confirmer ou
          écarter une suggestion. Vous pouvez consulter la file de rapprochement.
        </Notice>
      ) : null}

      {review.truncated ? (
        <Notice tone="warning">
          Seules les {review.limit} factures importées les plus récentes sont affichées : la
          file peut être incomplète.
        </Notice>
      ) : null}

      {total === 0 ? (
        <Card title="Factures importées">
          <EmptyState
            title="Aucune facture importée"
            description="Les factures, avoirs et clients arrivent par la synchronisation Stripe. La file de rapprochement s'affichera ici dès le premier import."
          />
        </Card>
      ) : (
        <>
          <Card
            title="À rapprocher"
            description={`${review.toReview.length} document(s) sans projet. Les suggestions ne sont jamais appliquées automatiquement ; confirmer une suggestion rattache le document au projet.`}
          >
            {review.toReview.length === 0 ? (
              <EmptyState
                title="Tout est rapproché"
                description="Chaque facture importée est rattachée à un projet."
              />
            ) : (
              <TableShell caption="Factures importées à rapprocher">
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>Document</th>
                    <th scope="col" className={thClass}>Client</th>
                    <th scope="col" className={thClass}>Émission</th>
                    <th scope="col" className={thClass}>Montant</th>
                    <th scope="col" className={thClass}>Suggestions</th>
                    {canManage ? <th scope="col" className={thClass}>Actions</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {review.toReview.map((invoice) => (
                    <tr key={invoice.id}>
                      {documentCell(invoice)}
                      <td className={tdClass}>{invoice.customerName ?? "Client inconnu"}</td>
                      {dateCell(invoice)}
                      <td className={tdClass}>
                        {invoice.amount} {invoice.currency}
                      </td>
                      <td className={tdClass}>
                        {invoice.suggestions.length === 0 ? (
                          <span className="text-xs text-zinc-600 dark:text-zinc-400">
                            Aucune suggestion : renseignez project_ref dans Stripe ou la
                            référence de facturation du projet.
                          </span>
                        ) : (
                          <ul className="space-y-2">
                            {invoice.suggestions.map((suggestion) => (
                              <li key={suggestion.projectId}>
                                <span className="font-medium">{suggestion.projectName}</span>{" "}
                                <Badge tone={confidenceTone(suggestion.confidence)}>
                                  {CONFIDENCE_LABELS[suggestion.confidence]}
                                </Badge>{" "}
                                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                                  {suggestion.score} pts
                                </span>
                                <span className="block text-xs text-zinc-600 dark:text-zinc-400">
                                  {suggestion.evidence
                                    .map(
                                      (item) =>
                                        `${SUGGESTION_EVIDENCE_LABELS[item.code]} (+${item.points})`,
                                    )
                                    .join(" · ")}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      {canManage ? (
                        <td className={tdClass}>
                          <div className="flex flex-col gap-2">
                            {invoice.suggestions.map((suggestion) => (
                              <SuggestionActions
                                key={suggestion.projectId}
                                invoiceId={invoice.id}
                                projectId={suggestion.projectId}
                                projectName={suggestion.projectName}
                              />
                            ))}
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>

          <Card
            title="Factures rapprochées"
            description={`${review.matched.length} document(s) rattaché(s) à un projet.`}
          >
            {review.matched.length === 0 ? (
              <EmptyState
                title="Aucune facture rapprochée"
                description="Les factures rattachées par métadonnée, par facture parente ou confirmées apparaîtront ici."
              />
            ) : (
              <TableShell caption="Factures importées rapprochées">
                <thead>
                  <tr>
                    <th scope="col" className={thClass}>Document</th>
                    <th scope="col" className={thClass}>Client</th>
                    <th scope="col" className={thClass}>Émission</th>
                    <th scope="col" className={thClass}>Montant</th>
                    <th scope="col" className={thClass}>Projet</th>
                    <th scope="col" className={thClass}>Rapprochement</th>
                  </tr>
                </thead>
                <tbody>
                  {review.matched.map((invoice) => (
                    <tr key={invoice.id}>
                      {documentCell(invoice)}
                      <td className={tdClass}>{invoice.customerName ?? "Client inconnu"}</td>
                      {dateCell(invoice)}
                      <td className={tdClass}>
                        {invoice.amount} {invoice.currency}
                      </td>
                      <td className={tdClass}>
                        {invoice.projectName ?? "Projet introuvable"}
                        {invoice.projectArchived ? (
                          <>
                            {" "}
                            <Badge>Archivé</Badge>
                          </>
                        ) : null}
                      </td>
                      <td className={tdClass}>
                        {invoice.match ? (
                          <>
                            {invoice.match.label}
                            {invoice.match.detail ? (
                              <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                                {invoice.match.detail}
                              </span>
                            ) : null}
                            <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                              {formatInstant(invoice.match.at, {
                                timeZone: publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE,
                              })}
                            </span>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
          </Card>
        </>
      )}
    </>
  );
}
