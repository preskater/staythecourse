import Link from "next/link";
import { AI_COSTS_TABS, type AiCostsQueryTab, type AiCostsTab } from "@/modules/ai-costs/types";

/**
 * The AI costs page's sections. `overview`, `explorer`, `budgets` and `subscriptions`
 * share one page and live in the URL (`?tab=`); the inbox, the provider keys and the
 * invoice reconciliation are their own routes. Either way a view stays shareable and
 * only the active section's queries run.
 */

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
