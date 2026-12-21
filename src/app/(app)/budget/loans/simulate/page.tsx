import Link from "next/link";
import { PageHeader } from "@/components/ui";
import { ModuleDisabled } from "@/components/module-disabled";
import { requireUser } from "@/lib/auth/guard";
import { shiftMonthKey, toDateOnlyString, todayDateOnly } from "@/lib/dates";
import { publicEnv } from "@/lib/env";
import { DEFAULT_CURRENCY, isSupportedCurrency } from "@/lib/money";
import { hasModule } from "@/modules/catalog/catalog";
import { listPropertyOptions } from "@/modules/real-estate/repository";
import { LoanSimulation } from "./loan-simulation";

export const dynamic = "force-dynamic";

/**
 * "Simuler un prêt" (M21-04): the form and its read-only results.
 *
 * The session and the budget entitlement are checked here before anything is read;
 * property options are only loaded when the real-estate module is active. The page
 * writes nothing and passes plain data to the client component.
 */
export default async function LoanSimulationPage() {
  const user = await requireUser();

  if (!hasModule(user.workspace, "budget")) {
    return <ModuleDisabled moduleKey="budget" workspace={user.workspace} />;
  }

  const canLinkProperty = hasModule(user.workspace, "real-estate");
  const properties = canLinkProperty ? await listPropertyOptions(user.workspace.id) : [];
  const configuredCurrency = publicEnv.NEXT_PUBLIC_DEFAULT_CURRENCY;
  const defaultCurrency = isSupportedCurrency(configuredCurrency)
    ? configuredCurrency
    : DEFAULT_CURRENCY;
  const currentMonth = toDateOnlyString(
    todayDateOnly(publicEnv.NEXT_PUBLIC_DEFAULT_TIME_ZONE),
  ).slice(0, 7);
  const defaultFirstDueMonth = shiftMonthKey(currentMonth, 1);

  return (
    <>
      <PageHeader
        title="Simuler un prêt"
        description="Estimez la mensualité, le coût total et l'échéancier complet d'un prêt envisagé. La simulation reste dans cette page : aucun prêt, aucune transaction ni aucun brouillon n'est enregistré."
        actions={
          <Link
            href="/budget?tab=loans"
            className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            Retour aux prêts
          </Link>
        }
      />
      <LoanSimulation
        properties={properties}
        canLinkProperty={canLinkProperty}
        defaultCurrency={defaultCurrency}
        defaultFirstDueMonth={defaultFirstDueMonth}
      />
    </>
  );
}
