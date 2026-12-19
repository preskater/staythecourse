import Link from "next/link";
import { Badge, Card, EmptyState, Notice, PageHeader, submitClass } from "@/components/ui";
import { formatInstant } from "@/lib/dates";
import { requireUser } from "@/lib/auth/guard";
import { MODULE_CATALOG, PAGE_MODULES, type ModuleKey } from "@/modules/catalog/catalog";
import { planAllowsModule } from "@/modules/catalog/entitlements";
import { readWorkspacePlan } from "@/modules/catalog/repository";
import { hasPermission } from "@/modules/identity/permissions";
import {
  ONBOARDING_STEPS,
  STEP_LABELS,
  WORKSPACE_KINDS,
  WORKSPACE_KIND_LABELS,
  canOpenSourcesStep,
  onboardingProgress,
  onboardingStepSchema,
  stepStatus,
  visibleSources,
  type OnboardingStep,
} from "@/modules/onboarding/domain";
import {
  getOnboardingState,
  readProjectMappingCounts,
  readSourceCounts,
} from "@/modules/onboarding/repository";
import {
  acknowledgePrivacyAction,
  completeStepAction,
  saveModulesAction,
  saveWorkspaceTypeAction,
  skipOnboardingAction,
  skipStepAction,
} from "./actions";

export const dynamic = "force-dynamic";

const STATUS_MESSAGES: Record<string, { tone: "info" | "warning" | "error"; text: string }> = {
  saved: { tone: "info", text: "Étape enregistrée." },
  skipped: { tone: "info", text: "Étape passée : aucune donnée n'a été modifiée." },
  skipped_all: {
    tone: "info",
    text: "Assistant passé : aucune donnée n'a été modifiée. Vous pouvez le reprendre à tout moment depuis cette page.",
  },
  invalid: { tone: "error", text: "Formulaire invalide : rien n'a été enregistré." },
  not_entitled: {
    tone: "error",
    text: "Un module sélectionné n'est pas inclus dans l'offre de l'espace : rien n'a été enregistré.",
  },
  unconfirmed: { tone: "warning", text: "Cochez la case pour confirmer avant de continuer." },
  forbidden: {
    tone: "error",
    text: "Seuls le propriétaire et les administrateurs de l'espace peuvent modifier l'assistant.",
  },
  privacy_required: {
    tone: "warning",
    text: "Confirmez d'abord l'étape « Confidentialité » : la source ne peut pas être marquée terminée avant.",
  },
  error: { tone: "error", text: "Enregistrement impossible pour le moment. Réessayez dans un instant." },
};

const secondaryButtonClass =
  "rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-800";

const stepLinkClass =
  "text-sm underline underline-offset-2 hover:text-zinc-900 dark:hover:text-zinc-100";

/** Modules needed before a repository can be mapped to a project (M14-01). */
const MAPPING_MODULE_KEYS: readonly ModuleKey[] = ["micro-business", "development"];

function StepFormActions({ step }: { step: OnboardingStep }) {
  return (
    <div className="mt-4 flex flex-wrap gap-2">
      <form action={completeStepAction}>
        <input type="hidden" name="step" value={step} />
        <button type="submit" className={submitClass}>
          Étape terminée
        </button>
      </form>
      <form action={skipStepAction}>
        <input type="hidden" name="step" value={step} />
        <button type="submit" className={secondaryButtonClass}>
          Passer cette étape
        </button>
      </form>
    </div>
  );
}

/**
 * « Assistant » — guided onboarding (M19-01).
 *
 * A guide over existing flows, not a gate: every step is saved on its own so leaving and
 * coming back resumes where it stopped, skipping writes no workspace data, and the other
 * pages stay usable at all times. The source step is the only one behind the privacy
 * acknowledgement: before it, no connection table is read.
 */
export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  const params = await searchParams;
  const canManage = hasPermission(user.workspace.role, "manage-modules");

  const [state, plan] = await Promise.all([
    getOnboardingState(user.workspace.id),
    readWorkspacePlan(user.workspace.id),
  ]);
  const progress = onboardingProgress(state.steps);
  const requested =
    typeof params.step === "string" ? onboardingStepSchema.safeParse(params.step) : null;
  const step = requested && requested.success ? requested.data : progress.nextStep;

  // Source statuses are read only when the privacy acknowledgement exists and the
  // source step is being shown; no provider is contacted anywhere on this page.
  const sources =
    step === "SOURCES" && canOpenSourcesStep(state.privacyAcknowledgedAt)
      ? visibleSources(user.workspace.modules, await readSourceCounts(user.workspace.id))
      : null;
  const mappingCounts =
    step === "PROJECT_MAPPING" ? await readProjectMappingCounts(user.workspace.id) : null;

  const status = typeof params.status === "string" ? params.status : null;
  const message = status ? STATUS_MESSAGES[status] : undefined;
  const decidedLabel = progress.decided > 1 ? "décidées" : "décidée";

  return (
    <>
      <PageHeader
        title="Assistant de démarrage"
        description={`${progress.decided} étape${progress.decided > 1 ? "s" : ""} sur ${progress.total} ${decidedLabel} dans l'espace « ${user.workspace.name} ». Chaque étape est enregistrée : vous pouvez quitter et reprendre plus tard.`}
        actions={
          canManage && !progress.complete ? (
            <form action={skipOnboardingAction}>
              <button type="submit" className={secondaryButtonClass}>
                Passer l&apos;assistant
              </button>
            </form>
          ) : undefined
        }
      />

      {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}

      {canManage ? null : (
        <Notice tone="info">
          Seuls le propriétaire et les administrateurs de l&apos;espace peuvent modifier
          l&apos;assistant.
        </Notice>
      )}

      <nav aria-label="Étapes de l'assistant">
        <ol className="flex flex-wrap gap-2">
          {ONBOARDING_STEPS.map((key, index) => {
            const recorded = stepStatus(state.steps, key);
            const current = key === step;

            return (
              <li key={key}>
                <Link
                  href={`/onboarding?step=${key}`}
                  aria-current={current ? "step" : undefined}
                  className={
                    current
                      ? "inline-flex items-center gap-2 rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  }
                >
                  {index + 1}. {STEP_LABELS[key]}
                  {recorded ? (
                    <span className={`text-xs ${current ? "opacity-80" : "text-zinc-500 dark:text-zinc-400"}`}>
                      {recorded === "DONE" ? "terminée" : "passée"}
                    </span>
                  ) : null}
                </Link>
              </li>
            );
          })}
        </ol>
      </nav>

      {step === "WORKSPACE_TYPE" ? (
        <Card
          title="1. Type d'espace"
          description="Le type qualifie l'espace. Il ne change pas les modules : ceux-ci se choisissent à l'étape suivante."
        >
          <form action={saveWorkspaceTypeAction} className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">Type de l&apos;espace « {user.workspace.name} »</span>
              <select
                name="kind"
                defaultValue={user.workspace.kind}
                disabled={!canManage}
                className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
              >
                {WORKSPACE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {WORKSPACE_KIND_LABELS[kind]}
                  </option>
                ))}
              </select>
            </label>
            {canManage ? (
              <button type="submit" className={submitClass}>
                Enregistrer
              </button>
            ) : null}
          </form>
        </Card>
      ) : null}

      {step === "MODULES" ? (
        <Card
          title="2. Modules"
          description="Cochez ce que l'espace doit utiliser. Décocher un module ne supprime rien : ses données sont conservées et réapparaissent dès sa réactivation."
        >
          <form action={saveModulesAction} className="flex flex-col gap-3">
            <fieldset disabled={!canManage} className="flex flex-col gap-3">
              <legend className="sr-only">Modules actifs</legend>
              {PAGE_MODULES.map((key) => {
                const definition = MODULE_CATALOG[key];
                const active = user.workspace.modules.includes(key);
                const entitled = planAllowsModule(plan.planKey, key);

                if (!entitled) {
                  return (
                    <div key={key} className="flex items-start gap-2 text-sm opacity-70">
                      <span>
                        <span className="font-medium">{definition.label}</span>
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          Non inclus dans l&apos;offre « {plan.label} ».
                        </span>
                      </span>
                    </div>
                  );
                }

                return (
                  <label key={key} className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      name="modules"
                      value={key}
                      defaultChecked={active}
                      className="mt-1"
                    />
                    <span>
                      <span className="font-medium">{definition.label}</span>
                      {definition.requires.length > 0 ? (
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          Prérequis :{" "}
                          {definition.requires
                            .map((required) => MODULE_CATALOG[required].label)
                            .join(", ")}
                          .
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </fieldset>
            {canManage ? (
              <div>
                <button type="submit" className={submitClass}>
                  Enregistrer les modules
                </button>
              </div>
            ) : null}
          </form>
        </Card>
      ) : null}

      {step === "PRIVACY" ? (
        <Card
          title="3. Confidentialité"
          description="Ce que le dashboard fait de vos données, avant toute connexion à un fournisseur."
        >
          <ul className="list-disc space-y-2 pl-5 text-sm text-zinc-700 dark:text-zinc-300">
            <li>Vos données restent dans votre propre base PostgreSQL ; aucune télémétrie tierce n&apos;est ajoutée.</li>
            <li>
              Les données sont stockées par espace, avec des rôles qui limitent ce que chaque
              membre peut lire, écrire ou exporter.
            </li>
            <li>
              Les accès aux fournisseurs sont en lecture seule : jetons GitHub/GitLab limités à la
              lecture, clés IA utilisées uniquement pour importer l&apos;usage et les coûts.
            </li>
            <li>
              Les secrets sont chiffrés côté serveur (AES-256-GCM) et ne sont jamais renvoyés au
              navigateur, même masqués.
            </li>
            <li>
              La connexion bancaire passe par le formulaire hébergé finAPI : l&apos;application ne
              reçoit ni identifiant bancaire ni code de confirmation et ne stocke pas d&apos;IBAN
              complet.
            </li>
            <li>
              Aucun contenu de code source n&apos;est copié dans le dashboard ; les exports sont
              créés à la demande.
            </li>
          </ul>
          {canManage ? (
            <form action={acknowledgePrivacyAction} className="mt-4 flex flex-col gap-3">
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
                <span>
                  J&apos;ai lu ces explications et je comprends quelles données seront lues lors
                  des étapes suivantes.
                </span>
              </label>
              <div>
                <button type="submit" className={submitClass}>
                  Confirmer
                </button>
              </div>
            </form>
          ) : null}
          {state.privacyAcknowledgedAt ? (
            <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
              Confirmé le {formatInstant(state.privacyAcknowledgedAt)}.
            </p>
          ) : null}
        </Card>
      ) : null}

      {step === "SOURCES" ? (
        <Card
          title="4. Sources"
          description="Connectez au moins une source pour les modules actifs, puis revenez ici. Chaque lien ouvre la page de connexion existante ; l'assistant n'appelle aucun fournisseur lui-même."
        >
          {sources === null ? (
            <>
              <Notice tone="warning">
                Confirmez d&apos;abord l&apos;étape « Confidentialité » pour afficher les sources
                et leurs liens de connexion. Aucune donnée de fournisseur n&apos;est lue tant que
                ce n&apos;est pas fait.
              </Notice>
              <p className="mt-3">
                <Link href="/onboarding?step=PRIVACY" className={stepLinkClass}>
                  Aller à l&apos;étape Confidentialité
                </Link>
              </p>
            </>
          ) : sources.length === 0 ? (
            <EmptyState
              title="Aucun module à connecter"
              description="Aucun module actif ne dispose d'une source à connecter. Vous pouvez passer cette étape ou activer un module à l'étape Modules."
              action={
                <Link href="/onboarding?step=MODULES" className={secondaryButtonClass}>
                  Voir les modules
                </Link>
              }
            />
          ) : (
            <ul className="flex flex-col gap-3">
              {sources.map((source) => (
                <li
                  key={source.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-zinc-200 p-3 dark:border-zinc-800"
                >
                  <div>
                    <p className="flex flex-wrap items-center gap-2 font-medium">
                      {source.label}
                      <Badge tone={source.count > 0 ? "positive" : "neutral"}>
                        {source.count === 0
                          ? "Aucune connexion"
                          : source.count === 1
                            ? "1 connexion enregistrée"
                            : `${source.count} connexions enregistrées`}
                      </Badge>
                    </p>
                    <p className="text-sm text-zinc-600 dark:text-zinc-400">{source.description}</p>
                  </div>
                  <Link href={source.href} className={secondaryButtonClass}>
                    Configurer
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {canManage ? <StepFormActions step="SOURCES" /> : null}
        </Card>
      ) : null}

      {step === "PROJECT_MAPPING" ? (
        <Card
          title="5. Projet"
          description="Relier un dépôt à un projet pour que l'activité et les coûts soient attribués au bon endroit."
        >
          {(() => {
            const missing = MAPPING_MODULE_KEYS.filter(
              (key) => !user.workspace.modules.includes(key),
            );

            if (missing.length > 0) {
              return (
                <Notice tone="info">
                  Cette étape demande les modules{" "}
                  {missing.map((key) => MODULE_CATALOG[key].label).join(" et ")}. Activez-les à
                  l&apos;étape Modules pour relier un dépôt à un projet.
                </Notice>
              );
            }

            return (
              <div className="flex flex-col gap-3 text-sm text-zinc-700 dark:text-zinc-300">
                <p>
                  Pour relier un dépôt : créez un client et un projet, connectez et synchronisez
                  GitHub ou GitLab, puis ajoutez la règle dépôt → projet.
                </p>
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Projets actifs :{" "}
                    {mappingCounts?.projects === 0
                      ? "aucun"
                      : `${mappingCounts?.projects ?? 0}`}
                  </li>
                  <li>
                    Règles dépôt → projet :{" "}
                    {mappingCounts?.mappings === 0
                      ? "aucune"
                      : `${mappingCounts?.mappings ?? 0}`}
                  </li>
                </ul>
                <div className="flex flex-wrap gap-3">
                  <Link href="/micro-business" className={stepLinkClass}>
                    Clients et projets
                  </Link>
                  <Link href="/micro-business/mapping" className={stepLinkClass}>
                    Dépôts et mapping
                  </Link>
                </div>
              </div>
            );
          })()}
          {canManage ? <StepFormActions step="PROJECT_MAPPING" /> : null}
        </Card>
      ) : null}

      {step === null ? (
        <Card
          title="Assistant terminé"
          description="Toutes les étapes ont reçu une décision. Vous pouvez rouvrir une étape ci-dessus ou continuer dans le dashboard."
        >
          <p className="text-sm text-zinc-700 dark:text-zinc-300">
            Les étapes passées n&apos;ont modifié aucune donnée. Les modules, connexions et
            projets restent accessibles depuis la navigation.
          </p>
          <p className="mt-3">
            <Link href="/dashboard" className={stepLinkClass}>
              Retour au tableau de bord
            </Link>
          </p>
        </Card>
      ) : null}
    </>
  );
}
