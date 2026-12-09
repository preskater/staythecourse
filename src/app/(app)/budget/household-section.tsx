import {
  Badge,
  Card,
  EmptyState,
  Notice,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { formatMonthLabel, monthRange, parseMonthKey } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import type { CategoryKind } from "@/modules/budget/domain";
import { GOAL_STATUS_LABELS } from "@/modules/budget/goals";
import { buildHouseholdOverview } from "@/modules/budget/household";
import {
  listHouseholdAccountBalances,
  listHouseholdBudgets,
  listHouseholdGoalContributions,
  listHouseholdGoals,
  listHouseholdTransactions,
} from "@/modules/budget/repository";
import type { Viewer } from "@/modules/identity/scope";
import { listWorkspaceMembers } from "@/modules/identity/repository";
import { HouseholdRecommendations } from "./household-recommendations";

const CATEGORY_KIND_LABELS: Record<CategoryKind, string> = {
  INCOME: "Recette",
  EXPENSE: "Dépense",
};

const PERCENTAGE_FORMAT = new Intl.NumberFormat("fr-FR", {
  maximumFractionDigits: 1,
});

/**
 * "Foyer" tab (M8-03): the household's shared money for one month.
 *
 * Read-only and server-rendered. The section reads shared rows only, aggregates them
 * through the budget module's documented rules and never converts a currency. A month
 * with nothing shared is said empty — not shown as zero — and a member without a shared
 * row is said to have no shared data. Nothing on the page reveals whether a hidden
 * (private or read-only) row exists.
 */
export async function HouseholdSection({
  viewer,
  monthKey,
}: {
  viewer: Viewer;
  /** `YYYY-MM`, the month shared by every tab. */
  monthKey: string;
}) {
  const { year, month } = parseMonthKey(monthKey);
  const range = monthRange(year, month);
  const monthLabel = formatMonthLabel(year, month);

  const [transactions, budgets, goals, contributions, members] = await Promise.all([
    listHouseholdTransactions(viewer, { from: range.start, to: range.end }),
    listHouseholdBudgets(viewer, { year, month }),
    listHouseholdGoals(viewer),
    listHouseholdGoalContributions(viewer),
    listWorkspaceMembers(viewer.workspaceId),
  ]);

  const sharedAccountIds = [
    ...new Set(
      goals.flatMap((goal) =>
        goal.accountId !== null && goal.accountShared ? [goal.accountId] : [],
      ),
    ),
  ];
  const accountBalances = await listHouseholdAccountBalances(
    viewer,
    sharedAccountIds,
  );

  const overview = buildHouseholdOverview({
    transactions: transactions.rows,
    budgets,
    goals,
    contributions: contributions.rows,
    accountBalances,
    members: members.map((member) => ({
      userId: member.userId,
      // A household shares a workspace; the name when set, the account email otherwise.
      label: member.name ?? member.email,
    })),
  });

  return (
    <Card
      title={`Vue du foyer — ${monthLabel}`}
      description="Revenus, dépenses, enveloppes et objectifs marqués « Partagé », sur des comptes partagés. Les lignes privées ou en lecture seule n'y figurent jamais : une absence ne dit rien de ce qu'elles contiennent. Les virements comptent selon leur signe et leur volume est indiqué à part ; aucune devise n'est convertie. Un mois sans donnée partagée est dit vide, jamais zéro."
    >
      <form method="get" action="/budget" className="mb-4 flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="household" />

        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Mois affiché</span>
          <input
            type="month"
            name="month"
            defaultValue={monthKey}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
          />
        </label>

        <button
          type="submit"
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
        >
          Afficher
        </button>
      </form>

      {transactions.truncated || contributions.truncated ? (
        <div className="mb-4">
          <Notice tone="warning">
            La limite de lecture du mois est atteinte : les totaux affichés sont partiels.
          </Notice>
        </div>
      ) : null}

      <h3 className="mb-2 text-base font-medium">Totaux partagés</h3>
      {overview.hasSharedTransactions ? (
        <TableShell caption="Totaux partagés du mois par devise">
          <thead>
            <tr>
              <th className={thClass}>Devise</th>
              <th className={`${thClass} text-right`}>Revenus</th>
              <th className={`${thClass} text-right`}>Dépenses</th>
              <th className={`${thClass} text-right`}>Solde</th>
              <th className={`${thClass} text-right`}>Virements</th>
            </tr>
          </thead>
          <tbody>
            {overview.currencyTotals.map((totals) => (
              <tr key={totals.currency}>
                <td className={tdClass}>{totals.currency}</td>
                <td className={`${tdClass} text-right`}>
                  {formatMoney({ amount: totals.income, currency: totals.currency })}
                </td>
                <td className={`${tdClass} text-right`}>
                  {formatMoney({ amount: totals.expenses, currency: totals.currency })}
                </td>
                <td className={`${tdClass} text-right`}>
                  {formatMoney({ amount: totals.net, currency: totals.currency })}
                </td>
                <td className={`${tdClass} text-right`}>
                  {formatMoney({ amount: totals.transfers, currency: totals.currency })}
                </td>
              </tr>
            ))}
          </tbody>
        </TableShell>
      ) : (
        <EmptyState
          title={`Aucune donnée partagée pour ${monthLabel}`}
          description="Ce n'est pas un total à zéro : aucune opération marquée « Partagé » sur un compte partagé n'existe pour ce mois."
        />
      )}

      <h3 className="mt-8 mb-2 text-base font-medium">Par membre</h3>
      <TableShell caption="Contributions partagées par membre">
        <thead>
          <tr>
            <th className={thClass}>Membre</th>
            <th className={thClass}>Devise</th>
            <th className={`${thClass} text-right`}>Revenus partagés</th>
            <th className={`${thClass} text-right`}>Dépenses partagées</th>
            <th className={`${thClass} text-right`}>Versements objectifs</th>
          </tr>
        </thead>
        <tbody>
          {overview.members.map((member) =>
            member.hasSharedData ? (
              member.byCurrency.map((row, index) => (
                <tr key={`${member.userId ?? "none"}-${row.currency}`}>
                  <td className={tdClass}>{index === 0 ? member.label : ""}</td>
                  <td className={tdClass}>{row.currency}</td>
                  <td className={`${tdClass} text-right`}>
                    {formatMoney({ amount: row.income, currency: row.currency })}
                  </td>
                  <td className={`${tdClass} text-right`}>
                    {formatMoney({ amount: row.expenses, currency: row.currency })}
                  </td>
                  <td className={`${tdClass} text-right`}>
                    {row.goalContributions.isZero()
                      ? "—"
                      : formatMoney({
                          amount: row.goalContributions,
                          currency: row.currency,
                        })}
                  </td>
                </tr>
              ))
            ) : (
              <tr key={member.userId ?? "none"}>
                <td className={tdClass}>{member.label}</td>
                <td className={tdClass} colSpan={4}>
                  Aucune donnée partagée pour ce mois.
                </td>
              </tr>
            ),
          )}
        </tbody>
      </TableShell>

      <h3 className="mt-8 mb-2 text-base font-medium">Enveloppes partagées</h3>
      {overview.hasSharedBudgets ? (
        <TableShell caption="Enveloppes budgétaires partagées du mois">
          <thead>
            <tr>
              <th className={thClass}>Catégorie</th>
              <th className={thClass}>Nature</th>
              <th className={thClass}>Devise</th>
              <th className={`${thClass} text-right`}>Montant prévu</th>
            </tr>
          </thead>
          <tbody>
            {overview.envelopes.map((envelope) => (
              <tr key={`${envelope.categoryName}-${envelope.categoryKind}-${envelope.currency}`}>
                <td className={tdClass}>{envelope.categoryName}</td>
                <td className={tdClass}>
                  {CATEGORY_KIND_LABELS[envelope.categoryKind]}
                </td>
                <td className={tdClass}>{envelope.currency}</td>
                <td className={`${tdClass} text-right`}>
                  {formatMoney({
                    amount: envelope.amount,
                    currency: envelope.currency,
                  })}
                </td>
              </tr>
            ))}
          </tbody>
        </TableShell>
      ) : (
        <EmptyState
          title={`Aucune enveloppe partagée pour ${monthLabel}`}
          description="Aucun budget marqué « Partagé » n'existe pour ce mois."
        />
      )}

      <h3 className="mt-8 mb-2 text-base font-medium">Objectifs partagés</h3>
      {overview.hasSharedGoals ? (
        <TableShell caption="Objectifs partagés et progression">
          <thead>
            <tr>
              <th className={thClass}>Objectif</th>
              <th className={thClass}>Devise</th>
              <th className={thClass}>Progression</th>
              <th className={thClass}>Statut</th>
            </tr>
          </thead>
          <tbody>
            {overview.goals.map((goal) => (
              <tr key={goal.id}>
                <td className={tdClass}>{goal.name}</td>
                <td className={tdClass}>{goal.currency}</td>
                <td className={tdClass}>
                  {goal.progress.kind === "KNOWN" ? (
                    <>
                      {formatMoney({
                        amount: goal.progress.current,
                        currency: goal.currency,
                      })}{" "}
                      sur{" "}
                      {formatMoney({
                        amount: goal.targetAmount,
                        currency: goal.currency,
                      })}{" "}
                      ({PERCENTAGE_FORMAT.format(goal.progress.percentage.toNumber())} %)
                    </>
                  ) : (
                    <span className="text-zinc-600 dark:text-zinc-400">
                      {goal.progress.reason}
                    </span>
                  )}
                </td>
                <td className={tdClass}>
                  <Badge
                    tone={
                      goal.status === "ACHIEVED"
                        ? "positive"
                        : goal.status === "ABANDONED"
                          ? "neutral"
                          : "warning"
                    }
                  >
                    {GOAL_STATUS_LABELS[goal.status]}
                  </Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </TableShell>
      ) : (
        <EmptyState
          title="Aucun objectif partagé"
          description="Aucun objectif marqué « Partagé » n'existe dans ce foyer."
        />
      )}

      <HouseholdRecommendations viewer={viewer} monthKey={monthKey} />
    </Card>
  );
}
