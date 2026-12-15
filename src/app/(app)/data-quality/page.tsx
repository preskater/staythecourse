import Link from "next/link";
import { Badge, Card, EmptyState, Notice, PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth/guard";
import { formatInstant } from "@/lib/dates";
import {
  DATA_QUALITY_SECTIONS,
  type DataQualitySection,
} from "@/modules/data-quality/domain";
import { readDataQualityReport } from "@/modules/data-quality/repository";

export const dynamic = "force-dynamic";

const SEVERITY_TONES = { error: "negative", warning: "warning" } as const;
const SEVERITY_LABELS = { error: "Erreur", warning: "Attention" } as const;

function SectionBody({
  section,
  empty,
}: {
  section: DataQualitySection;
  empty: string;
}) {
  if (section.state === "forbidden" || section.state === "inactive") {
    return (
      <EmptyState
        title={section.state === "forbidden" ? "Non accessible" : "Module inactif"}
        description={section.note ?? "Détection non exécutée."}
      />
    );
  }

  if (section.state === "error") {
    return (
      <Notice tone="error">
        {section.note ?? "Lecture impossible pour le moment : ce n'est pas une absence de problème."}
      </Notice>
    );
  }

  if (section.findings.length === 0) {
    return <EmptyState title="Rien détecté" description={section.note ?? empty} />;
  }

  return (
    <>
      {section.note ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{section.note}</p>
      ) : null}
      {section.truncated ? (
        <Notice tone="warning">
          Liste tronquée : seuls les premiers constats sont affichés.
        </Notice>
      ) : null}
      <ul className="flex flex-col gap-3">
        {section.findings.map((finding) => (
          <li
            key={finding.id}
            className="flex flex-col gap-1 border-b border-zinc-100 pb-3 last:border-b-0 last:pb-0 dark:border-zinc-800"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={SEVERITY_TONES[finding.severity]}>
                {SEVERITY_LABELS[finding.severity]}
              </Badge>
              <span className="text-sm font-medium">{finding.title}</span>
            </div>
            <p className="text-sm text-zinc-700 dark:text-zinc-300">{finding.detail}</p>
            <Link
              href={finding.href}
              className="text-sm underline underline-offset-2"
            >
              {finding.hrefLabel}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * « Qualité des données » (M18-04).
 *
 * Read-only reconciliation and data-quality center: deterministic detectors over
 * sync runs, imports, cost allocation, invoice reconciliation and the visible
 * transaction ledger. Findings never fix anything and never carry raw payloads;
 * each links to its resolution workflow, where existing permissions still apply.
 */
export default async function DataQualityPage() {
  const user = await requireUser();
  const report = await readDataQualityReport(user);

  return (
    <>
      <PageHeader
        title="Qualité des données"
        description={`Constats au ${formatInstant(report.generatedAt)}. Détecteurs déterministes, lecture seule : aucune correction automatique, rien n'est fusionné ni modifié.`}
      />

      <Card
        title="Synthèse"
        description="Ce que les détecteurs ont trouvé sur les données actuelles de cet espace."
      >
        <ul className="flex flex-wrap gap-2 text-sm">
          {DATA_QUALITY_SECTIONS.map((definition) => {
            const section = report.sections.find(
              (candidate) => candidate.category === definition.category,
            );
            const count = section?.state === "ok" ? section.findings.length : null;
            return (
              <li
                key={definition.category}
                className="rounded-full border border-zinc-200 px-3 py-1 dark:border-zinc-800"
              >
                {definition.label} :{" "}
                {count !== null
                  ? count
                  : section?.state === "forbidden"
                    ? "non accessible"
                    : section?.state === "inactive"
                      ? "module inactif"
                      : "erreur de lecture"}
              </li>
            );
          })}
        </ul>
      </Card>

      {DATA_QUALITY_SECTIONS.map((definition) => {
        const section = report.sections.find(
          (candidate) => candidate.category === definition.category,
        );
        return (
          <Card
            key={definition.category}
            title={definition.label}
            description={definition.rule}
          >
            {section ? (
              <SectionBody section={section} empty={definition.empty} />
            ) : (
              <Notice tone="error">Détecteur indisponible.</Notice>
            )}
          </Card>
        );
      })}
    </>
  );
}
