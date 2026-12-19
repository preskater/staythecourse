import Link from "next/link";

/**
 * The diagnostics sections. The system checks (SO-03) and the connector view
 * (M19-03) are separate routes: the first stays read-only, the second owns the
 * retry actions. Only the active section's queries run.
 */
export const DIAGNOSTICS_TABS = [
  { id: "system", href: "/diagnostics", label: "Système" },
  { id: "connectors", href: "/diagnostics/connectors", label: "Connecteurs" },
] as const;

export type DiagnosticsTab = (typeof DIAGNOSTICS_TABS)[number]["id"];

export function DiagnosticsTabs({ current }: { current: DiagnosticsTab }) {
  return (
    <nav aria-label="Sections du diagnostic" className="flex flex-wrap gap-1">
      {DIAGNOSTICS_TABS.map((tab) => (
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
