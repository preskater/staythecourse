import Link from "next/link";

/**
 * The AI costs page's sections. `overview`, `explorer`, `budgets` and `subscriptions`
 * share one page and live in the URL (`?tab=`); the inbox, the provider keys and the
 * invoice reconciliation are their own routes. Either way a view stays shareable and
 * only the active section's queries run.
 */
export const AI_COSTS_TABS = [
  { id: "overview", href: "/ai-costs", label: "Vue d'ensemble" },
  { id: "explorer", href: "/ai-costs?tab=explorer", label: "Explorer" },
  { id: "budgets", href: "/ai-costs?tab=budgets", label: "Budgets" },
  { id: "subscriptions", href: "/ai-costs?tab=subscriptions", label: "Abonnements" },
  { id: "inbox", href: "/ai-costs/inbox", label: "Coûts non alloués" },
  { id: "reconciliation", href: "/ai-costs/reconciliation", label: "Rapprochement des factures" },
  { id: "connections", href: "/ai-costs/connections", label: "Clés des fournisseurs" },
] as const;

export type AiCostsTab = (typeof AI_COSTS_TABS)[number]["id"];

/** Sections rendered by `/ai-costs` itself, selected with `?tab=`. */
export type AiCostsQueryTab = Extract<AiCostsTab, "overview" | "explorer" | "budgets" | "subscriptions">;

export function resolveAiCostsTab(requested: string | string[] | undefined): AiCostsQueryTab {
  return requested === "explorer" || requested === "budgets" || requested === "subscriptions"
    ? requested
    : "overview";
}

export function AiCostsTabs({ current }: { current: AiCostsTab }) {
  return (
    <nav aria-label="Sections des coûts IA" className="flex flex-wrap gap-1">
      {AI_COSTS_TABS.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          aria-current={tab.id === current ? "page" : undefined}
          className={
            tab.id === current
              ? "rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "rounded-md px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
          }
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
