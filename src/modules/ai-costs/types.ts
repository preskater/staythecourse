import type { InboxEntryState } from "@/modules/ai-costs/inbox";

/**
 * The AI costs page's sections. `overview`, `explorer`, `budgets` and `subscriptions`
 * share one page and live in the URL (`?tab=`); the others are their own routes.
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

export type InvoiceRateOption = { id: string; label: string };

export type InboxRow = {
  id: string;
  period: string;
  label: string;
  source: string;
  known: string;
  total: string;
  allocated: string;
  unallocated: string;
  state: InboxEntryState;
};

export type InboxPolicyOption = {
  id: string;
  name: string;
  version: number;
  /** Set when the policy needs one value per target (seats, usage, amounts). */
  measureLabel: string | null;
  targets: string[];
};
