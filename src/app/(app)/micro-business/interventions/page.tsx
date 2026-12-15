import { Notice, PageHeader } from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requireUser } from "@/lib/auth/guard";
import { hasModule } from "@/modules/catalog/catalog";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import { MicroBusinessTabs } from "../micro-business-tabs";
import { readCommercialInterventions } from "@/modules/micro-business/intervention-service";
import { canReadInternalRates } from "@/modules/micro-business/rates";
import { InterventionSection } from "./intervention-section";

export const dynamic = "force-dynamic";

/**
 * « Interventions » — commercial intervention suggestions and drafts (M17-05).
 *
 * Margin and rate evidence exposes confidential internal costs: both the manager role
 * and `read-internal-rates` are required. Without them the page reads nothing and
 * shows an access notice.
 */
export default async function InterventionsPage() {
  const user = await requireUser();

  if (!hasModule(user.workspace, "micro-business")) {
    return <ModuleDisabled moduleKey="micro-business" workspace={user.workspace} />;
  }

  const canView =
    canManageBusinessRecords(user.workspace.role) &&
    canReadInternalRates(user.workspace.role);

  return (
    <>
      <PageHeader
        title="Interventions commerciales"
        description="Suggestions déterministes de revue de périmètre, tarif, facturation ou livraison, et brouillons créés par acceptation. Rien n'est envoyé automatiquement."
      />
      <MicroBusinessTabs current="/micro-business/interventions" />

      {canView ? (
        <InterventionSection view={await readCommercialInterventions(user)} />
      ) : (
        <Notice tone="warning">
          Ces constats utilisent des coûts internes et des brouillons destinés au client :
          ils demandent la permission « taux internes » et un rôle de gestionnaire
          (propriétaire ou administrateur). Aucune donnée n&apos;est lue sans ces droits.
        </Notice>
      )}
    </>
  );
}
