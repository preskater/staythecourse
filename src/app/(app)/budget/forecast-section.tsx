import Decimal from "decimal.js";
import Link from "next/link";
import {
  Badge,
  Card,
  Notice,
  StatCard,
  TableShell,
  tdClass,
  thClass,
} from "@/components/ui";
import { formatDateOnly, formatInstant, formatMonthLabel, monthKeysFrom, monthRange, parseMonthKey, shiftMonthKey, toDateOnlyString } from "@/lib/dates";
import { DEFAULT_CURRENCY, formatMoney, type Currency } from "@/lib/money";
import type { Viewer } from "@/modules/identity/scope";
import {
  ensureRecurringOccurrences,
  findRecurringEntry,
  findSalarySetting,
  findTransactionByExternalRef,
  listAccounts,
  listCategories,
  listRecurringEntries,
  listRecurringOccurrences,
  listSalaryRates,
  listTransactionsForSeries,
  listWorkDays,
  sumTransactionsByCurrency,
} from "@/modules/budget/repository";
import { buildDailyBalance, carryOverNet } from "@/modules/budget/evolution";
import { buildSimulatedBalances } from "@/modules/budget/projection";
import { listLoans } from "@/modules/loans/repository";
import {
  loanPaymentsInRange,
  loansWithoutSchedule,
  type LoanPayment,
} from "@/modules/loans/schedule";
import { sumPerCurrency } from "@/modules/budget/table-totals";
import {
  OCCURRENCE_STATUS_LABELS,
  plannedContributions,
  RECURRENCE_FREQUENCY_LABELS,
  signedForecastAmount,
  summariseForecastMonth,
  toRecurringEntryFormInitialValues,
  type ForecastContribution,
  type ForecastType,
  type RecurringOccurrenceStatus,
} from "@/modules/budget/recurrence";
import {
  computeSalarySummary,
  resolveSalaryRate,
  SALARY_CATEGORY_NAME,
  salaryBookingRef,
  salaryMonthContribution,
  type WorkDayRecord,
} from "@/modules/budget/salary";
import { DeleteRecurringButton } from "./delete-recurring-button";
import { MonthBalanceChart } from "./month-balance-chart";
import { OccurrenceActions } from "./occurrence-actions";
import { RecurringEntryForm } from "./recurring-entry-form";
import { SalaryBookingRow } from "./salary-booking-row";

/** "01/10": short enough for an axis tick, precise enough for a tooltip. */
const DAY_MONTH_FORMAT = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "UTC",
  day: "2-digit",
  month: "2-digit",
});

const TYPE_LABELS: Record<ForecastType, string> = {
  INCOME: "Recette",
  EXPENSE: "Dépense",
};

const STATUS_TONES: Record<
  RecurringOccurrenceStatus,
  "neutral" | "positive" | "warning"
> = {
  PENDING: "neutral",
  CONFIRMED: "positive",
  SKIPPED: "neutral",
  DISMISSED: "neutral",
};

/**
 * A loan instalment as a budget contribution, so the month's prévisionnel and the
 * schedule read it with the same rule as a series échéance. Loans carry no decision:
 * they are always pending. An instalment that could not be computed at all is left out
 * of the totals; a partial one (insurance not recorded) counts for its known part, and
 * the row names what is missing.
 */
function loanContributions(payments: readonly LoanPayment[]): ForecastContribution[] {
  return payments.flatMap((payment) =>
    payment.amount === null
      ? []
      : [
          {
            currency: payment.currency,
            type: "EXPENSE" as const,
            amount: payment.amount,
            status: "PENDING" as const,
          },
        ],
  );
}

/** Known loan outflow of the payments, grouped by currency (no conversion, ever). */
function loanTotalsByCurrency(payments: readonly LoanPayment[]): Map<Currency, Decimal> {
  const totals = new Map<Currency, Decimal>();

  for (const payment of payments) {
    if (payment.amount === null) {
      continue;
    }
    totals.set(payment.currency, (totals.get(payment.currency) ?? new Decimal(0)).plus(payment.amount));
  }

  return totals;
}

/**
 * "Prévisions" tab: the month's expected occurrences, and the series that produce them.
 *
 * Opening the month materialises its occurrences, idempotently: the unique
 * (recurringId, date) plus `skipDuplicates` make the write safe to repeat, and a
 * decided occurrence keeps its row, so it is never offered twice. Nothing here counts
 * in a total until it is confirmed — confirming goes through the very same creation
 * path as a manual entry; passing or discarding writes a decision and no transaction.
 * The month's salary prévision is computed from the simulator instead of being stored:
 * it follows the calendar day by day, and recording it calls the same booking action as
 * the Salaire tab, so the two can never disagree.
 */
export async function ForecastSection({
  viewer,
  monthKey,
  editRecurringId,
}: {
  viewer: Viewer;
  /** `YYYY-MM`, the month shared by every tab. */
  monthKey: string;
  /** `?editRecurring=`, an identifier to look up: a foreign one finds nothing. */
  editRecurringId?: string;
}) {
  const workspaceId = viewer.workspaceId;
  const { year, month } = parseMonthKey(monthKey);
  const range = monthRange(year, month);
  const monthLabel = formatMonthLabel(year, month);
  const previousKey = shiftMonthKey(monthKey, -1);
  const previous = parseMonthKey(previousKey);
  const previousRange = monthRange(previous.year, previous.month);
  const previousLabel = formatMonthLabel(previous.year, previous.month);

  await ensureRecurringOccurrences(workspaceId, year, month);

  // The scheduler reads the six months after the displayed one: their whole calendar and
  // their salary bookings are fetched once here, so the rows and the monthly prévision
  // below can never disagree about what is planned.
  const upcomingKeys = monthKeysFrom(shiftMonthKey(monthKey, 1), 6);
  const firstUpcoming = parseMonthKey(upcomingKeys[0]);
  const lastUpcoming = parseMonthKey(upcomingKeys[upcomingKeys.length - 1]);
  const upcomingRange = {
    from: monthRange(firstUpcoming.year, firstUpcoming.month).start,
    to: monthRange(lastUpcoming.year, lastUpcoming.month).end,
  };

  const [
    entries,
    occurrences,
    accounts,
    categories,
    salarySetting,
    rates,
    workDays,
    salaryBooking,
    upcomingWorkDays,
    upcomingBookings,
    recordedBefore,
    upcomingRecorded,
    monthOpening,
    monthRecorded,
    previousOccurrences,
    previousWorkDays,
    previousSalaryBooking,
    editTarget,
    loans,
  ] = await Promise.all([
    listRecurringEntries(workspaceId),
    listRecurringOccurrences(workspaceId, { from: range.start, to: range.end }),
    listAccounts(viewer),
    listCategories(workspaceId),
    findSalarySetting(workspaceId),
    listSalaryRates(workspaceId),
    // The month's calendar, read exactly like the Salaire tab reads it: the prévision
    // and the booking recompute the same figures from the same rows.
    listWorkDays(workspaceId, { from: range.start, to: range.end }),
    findTransactionByExternalRef(viewer, salaryBookingRef(year, month)),
    // The scheduler's salary: one read for the window's calendar, one booking lookup per
    // month (indexed through the stable `salary:YYYY-MM` reference).
    listWorkDays(workspaceId, upcomingRange),
    Promise.all(
      upcomingKeys.map((key) => {
        const parsed = parseMonthKey(key);
        return findTransactionByExternalRef(
          viewer,
          salaryBookingRef(parsed.year, parsed.month),
        );
      }),
    ),
    // The simulated balance starts from the recorded cumulative strictly before the
    // window, then walks the window's recorded operations month by month.
    sumTransactionsByCurrency(viewer, { before: upcomingRange.from }),
    listTransactionsForSeries(viewer, { from: upcomingRange.from, to: upcomingRange.to }),
    // The displayed month's own evolution: where its balance starts, and what is already
    // recorded inside it (the chart never guesses a balance nothing was recorded in).
    sumTransactionsByCurrency(viewer, { before: range.start }),
    listTransactionsForSeries(viewer, { from: range.start, to: range.end }),
    // The month before: its simulation is where this month's simulated balance starts.
    // Only what is still undecided counts — a decision became a recorded operation, and a
    // booked salary is already inside the recorded opening balance.
    listRecurringOccurrences(workspaceId, { from: previousRange.start, to: previousRange.end }),
    listWorkDays(workspaceId, { from: previousRange.start, to: previousRange.end }),
    findTransactionByExternalRef(
      viewer,
      salaryBookingRef(previous.year, previous.month),
    ),
    editRecurringId ? findRecurringEntry(workspaceId, editRecurringId) : Promise.resolve(null),
    // The loan registry, archived rows included: a loan whose payments are still due
    // belongs in the forecast even when it left the selection forms.
    listLoans(workspaceId),
  ]);

  const entryEditing = editTarget;
  const entryEditTargetIsHidden = Boolean(editRecurringId) && editTarget === null;

  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  const currencyByAccount = new Map(accounts.map((account) => [account.id, account.currency]));
  const pending = occurrences.filter((occurrence) => occurrence.status === "PENDING");
  const decided = occurrences.filter((occurrence) => occurrence.status !== "PENDING");

  // Salary prévision: computed from the simulator, never stored — it follows the
  // calendar and becomes the first row of the month's échéances while it is not
  // registered yet. The rate is the one in force for the displayed month.
  const displayedRate = resolveSalaryRate(rates, year, month);
  const salarySummary = displayedRate
    ? computeSalarySummary(workDays, displayedRate.hourlyRate)
    : null;
  const salaryAccounts = salarySetting
    ? accounts.filter((account) => account.currency === salarySetting.currency)
    : [];
  const workedDayCount = workDays.filter((day) => day.status === "WORKED").length;
  const lastClickedDay = workDays.length > 0 ? workDays[workDays.length - 1] : null;
  const salaryPending =
    salarySetting !== null &&
    displayedRate !== null &&
    salaryBooking === null &&
    lastClickedDay !== null;

  // What still waits for a decision this month, **with its date**: the same list feeds the
  // footer of the échéances table and the day-by-day chart, so the two cannot disagree.
  // The simulated salary is part of it while it is not registered — it is the first row of
  // the table, and it lands on the last clicked day.
  const pendingMovements: { currency: Currency; date: Date; amount: Decimal }[] = [];

  for (const occurrence of pending) {
    const entry = entriesById.get(occurrence.recurringId);
    if (!entry) {
      continue;
    }

    pendingMovements.push({
      currency: currencyByAccount.get(entry.accountId) ?? DEFAULT_CURRENCY,
      date: occurrence.date,
      amount: signedForecastAmount(entry.type, entry.amount),
    });
  }

  if (salaryPending && salarySetting && salarySummary && lastClickedDay) {
    pendingMovements.push({
      currency: salarySetting.currency,
      date: lastClickedDay.date,
      amount: salarySummary.totalAmount,
    });
  }

  // Loan instalments of the month: a real outflow the ledger knows nothing about yet,
  // because a loan carries no account. They count in the prévisionnel and the chart,
  // never in the échéances table's "en attente" footer — nothing can be confirmed here.
  const monthLoanPayments = loanPaymentsInRange(loans, range.start, range.end);
  const loanMovements = monthLoanPayments.flatMap((payment) =>
    payment.amount === null
      ? []
      : [{ currency: payment.currency, date: payment.date, amount: payment.amount.negated() }],
  );
  const loanTotals = loanTotalsByCurrency(monthLoanPayments);
  const unscheduledLoans = loansWithoutSchedule(loans);
  // Everything that still waits for the month's balance to move: series échéances, the
  // simulated salary and the loan instalments.
  const chartPendingMovements = [...pendingMovements, ...loanMovements];

  // Footer of the échéances table: signed net of what still waits for a decision, per
  // currency (see `sumPerCurrency` for the currency rule).
  const pendingTotals = sumPerCurrency(pendingMovements, (row) => row);

  // Day-by-day balance of the displayed month, per currency. A currency is drawn when
  // something was recorded in it, before the month or inside it: a currency nothing was
  // ever recorded in has an **unknown** balance, not a zero, so no line is invented (the
  // same rule as the simulated balance of the six-month schedule below). A truncated read
  // would make the curve partial, so the chart is hidden rather than shown wrong.
  const evolutionCurrencies = [
    ...new Set<Currency>([
      ...monthOpening.keys(),
      ...monthRecorded.transactions.map((transaction) => transaction.currency),
    ]),
  ].sort();

  // What the simulation had already counted at the end of the previous month and the
  // ledger never received: its undecided échéances, its simulated (unbooked) salary and
  // its loan instalments (a loan carries no account, so nothing ever records them here).
  // The simulated line starts from there instead of restarting from the recorded balance.
  const previousContributions: ForecastContribution[] = [];

  for (const occurrence of previousOccurrences) {
    const entry = entriesById.get(occurrence.recurringId);
    if (!entry) {
      continue;
    }

    previousContributions.push({
      currency: currencyByAccount.get(entry.accountId) ?? DEFAULT_CURRENCY,
      type: entry.type,
      amount: entry.amount,
      status: occurrence.status,
    });
  }

  previousContributions.push(
    ...loanContributions(loanPaymentsInRange(loans, previousRange.start, previousRange.end)),
  );

  const previousRate = resolveSalaryRate(rates, previous.year, previous.month);
  const previousSalary = salaryMonthContribution({
    rate:
      salarySetting && previousRate
        ? { hourlyRate: previousRate.hourlyRate, currency: salarySetting.currency }
        : null,
    days: previousWorkDays,
    booking: previousSalaryBooking,
  });

  if (previousSalary) {
    previousContributions.push(previousSalary);
  }

  const carryOverByCurrency = carryOverNet(previousContributions);

  const monthBalances = monthRecorded.truncated
    ? null
    : evolutionCurrencies.map((currency) => {
        // Absent from `monthOpening` means nothing was recorded before this month: the
        // first recorded operation of a currency starts it at zero, like the schedule.
        const opening = monthOpening.get(currency) ?? new Decimal(0);

        return {
          currency,
          opening,
          carryOver: carryOverByCurrency.get(currency) ?? new Decimal(0),
          points: buildDailyBalance({
            year,
            month,
            opening,
            carryOver: carryOverByCurrency.get(currency) ?? new Decimal(0),
            recorded: monthRecorded.transactions
              .filter((transaction) => transaction.currency === currency)
              .map((transaction) => ({
                date: transaction.operationDate,
                amount: transaction.amount,
              })),
            pending: chartPendingMovements
              .filter((movement) => movement.currency === currency)
              .map(({ date, amount }) => ({ date, amount })),
          }),
        };
      });

  // Currencies that only hold undecided movements: no recorded operation to build a
  // balance from, so the chart says so instead of drawing a line from zero.
  const pendingOnlyCurrencies = [...new Set(chartPendingMovements.map((movement) => movement.currency))]
    .filter((currency) => !evolutionCurrencies.includes(currency))
    .sort();

  // The month's prévisionnel: every expected movement, whatever its source — the series
  // échéances, the salary prévision and the loan instalments. Confirmed ones count (a
  // prévision that came true), passed and dismissed ones do not; the domain rule
  // decides, here we only hand in the contributions.
  const contributions: ForecastContribution[] = [];
  for (const occurrence of occurrences) {
    const entry = entriesById.get(occurrence.recurringId);
    if (!entry) {
      continue;
    }
    contributions.push({
      currency: currencyByAccount.get(entry.accountId) ?? DEFAULT_CURRENCY,
      type: entry.type,
      amount: entry.amount,
      status: occurrence.status,
    });
  }

  // One salary rule for the displayed month and the scheduler alike: a registered month
  // counts the amount that will really land, a month of clicked days its simulation, an
  // untouched calendar nothing at all.
  const salaryContribution = salaryMonthContribution({
    rate:
      salarySetting && displayedRate
        ? { hourlyRate: displayedRate.hourlyRate, currency: salarySetting.currency }
        : null,
    days: workDays,
    booking: salaryBooking,
  });

  if (salaryContribution) {
    contributions.push(salaryContribution);
  }

  contributions.push(...loanContributions(monthLoanPayments));

  const forecastTotals = summariseForecastMonth(contributions);

  // The scheduler looks at the months **after** the displayed one: six months of planned
  // occurrences, computed from the series (nothing is materialised ahead of time), each
  // completed with its salary — the simulation of its clicked days, or the amount already
  // booked. A month nobody clicked carries no salary: an empty calendar is not a zero.
  const upcomingWorkDaysByMonth = new Map<string, WorkDayRecord[]>();

  for (const day of upcomingWorkDays) {
    const key = toDateOnlyString(day.date).slice(0, 7);
    const bucket = upcomingWorkDaysByMonth.get(key);

    if (bucket) {
      bucket.push(day);
    } else {
      upcomingWorkDaysByMonth.set(key, [day]);
    }
  }

  // Loan instalments of the window, bucketed per month: they are computed from the loan
  // terms, never materialised, exactly like the series' occurrences.
  const upcomingLoanPaymentsByMonth = new Map<string, LoanPayment[]>();

  for (const payment of loanPaymentsInRange(loans, upcomingRange.from, upcomingRange.to)) {
    const key = toDateOnlyString(payment.date).slice(0, 7);
    const bucket = upcomingLoanPaymentsByMonth.get(key);

    if (bucket) {
      bucket.push(payment);
    } else {
      upcomingLoanPaymentsByMonth.set(key, [payment]);
    }
  }

  // Recorded operations inside the window, bucketed per month and currency: they already
  // exist, so the simulated balance advances with them — never projected a second time.
  const recordedByMonth = new Map<string, Map<Currency, Decimal>>();

  for (const transaction of upcomingRecorded.transactions) {
    const key = toDateOnlyString(transaction.operationDate).slice(0, 7);
    const byCurrency = recordedByMonth.get(key) ?? new Map<Currency, Decimal>();

    byCurrency.set(
      transaction.currency,
      (byCurrency.get(transaction.currency) ?? new Decimal(0)).plus(transaction.amount),
    );
    recordedByMonth.set(key, byCurrency);
  }

  const monthPlans = upcomingKeys.map((key, index) => {
    const parsed = parseMonthKey(key);
    const monthRate = resolveSalaryRate(rates, parsed.year, parsed.month);
    const salary = salaryMonthContribution({
      rate:
        salarySetting && monthRate
          ? { hourlyRate: monthRate.hourlyRate, currency: salarySetting.currency }
          : null,
      days: upcomingWorkDaysByMonth.get(key) ?? [],
      booking: upcomingBookings[index],
    });
    const monthContributions = plannedContributions(
      entries,
      parsed.year,
      parsed.month,
      currencyByAccount,
    );

    if (salary) {
      monthContributions.push(salary);
    }

    const monthLoanPayments = upcomingLoanPaymentsByMonth.get(key) ?? [];
    monthContributions.push(...loanContributions(monthLoanPayments));

    // Only the not-yet-recorded movements advance the simulated balance: a confirmed one
    // (a booked salary) is already a recorded operation of its month.
    const pendingNet = new Map<Currency, Decimal>();
    for (const totals of summariseForecastMonth(
      monthContributions.filter((contribution) => contribution.status === "PENDING"),
    )) {
      pendingNet.set(totals.currency, totals.net);
    }

    return {
      key,
      label: formatMonthLabel(parsed.year, parsed.month),
      totals: summariseForecastMonth(monthContributions),
      salary,
      loans: loanTotalsByCurrency(monthLoanPayments),
      recorded: recordedByMonth.get(key) ?? new Map<Currency, Decimal>(),
      pendingNet,
    };
  });

  // The simulated balance starts where the simulation actually stands: the recorded
  // cumulative before the window **plus the report simulé of the displayed month** — its
  // undecided échéances and its simulated salary, exactly what the chart above adds. Without
  // it the first upcoming month would ignore the month just displayed and disagree with the
  // chart. A truncated window read would make the monthly sums partial, so the column is
  // left out rather than shown wrong.
  const simulatedStart = new Map(recordedBefore);
  for (const [currency, amount] of carryOverByCurrency) {
    simulatedStart.set(currency, (simulatedStart.get(currency) ?? new Decimal(0)).plus(amount));
  }

  const simulatedBalances = upcomingRecorded.truncated
    ? null
    : buildSimulatedBalances({
        recordedBefore: simulatedStart,
        months: monthPlans.map((plan) => ({
          key: plan.key,
          recorded: plan.recorded,
          pending: plan.pendingNet,
        })),
      });
  const balancesByMonth = new Map(
    (simulatedBalances ?? []).map((entry) => [entry.key, entry.balances]),
  );

  // "Today" is the UTC calendar day, like every date-only value in the project: marking
  // an occurrence late cannot shift because of a display time zone.
  const now = new Date();
  const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  return (
    <>
      <Card
        title={`Échéances — ${monthLabel}`}
        description="Une échéance ne compte dans aucun total tant qu'elle n'est pas confirmée : confirmer crée l'opération dans le mois, passer ou écarter enregistre une décision sans aucune écriture."
      >
        <form method="get" action="/budget" className="mb-4 flex flex-wrap items-end gap-2">
          <input type="hidden" name="tab" value="forecast" />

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

        {forecastTotals.length > 0 ? (
          <div className="mb-4 flex flex-col gap-2">
            <div className="grid gap-3 sm:grid-cols-3">
              {forecastTotals.map((totals) => (
                <div key={totals.currency} className="contents">
                  <StatCard
                    label={`Recettes prévues (${totals.currency})`}
                    value={formatMoney({ amount: totals.income, currency: totals.currency })}
                  />
                  <StatCard
                    label={`Dépenses prévues (${totals.currency})`}
                    value={formatMoney({ amount: totals.expenses, currency: totals.currency })}
                  />
                  <StatCard
                    label={`Solde prévisionnel (${totals.currency})`}
                    value={formatMoney({ amount: totals.net, currency: totals.currency })}
                    tone={totals.net.isNegative() ? "negative" : "positive"}
                    hint={`${totals.count} mouvement${totals.count > 1 ? "s" : ""} attendu${totals.count > 1 ? "s" : ""}${
                      totals.confirmedCount > 0
                        ? `, dont ${totals.confirmedCount} confirmé${totals.confirmedCount > 1 ? "s" : ""}`
                        : ""
                    }.`}
                  />
                </div>
              ))}
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Prévisionnel du mois : échéances des séries, salaire simulé et échéances de
              prêt, confirmés compris ; passés et écartés exclus. Une échéance de prêt dont
              le montant est partiel compte pour sa part connue, et le détail le dit plus
              bas. Aucune devise n&apos;est convertie — seules les opérations enregistrées
              entrent dans les totaux réels.
            </p>
          </div>
        ) : null}

        {monthBalances === null ? (
          <div className="mb-4">
            <Notice tone="warning">
              Trop d&apos;opérations enregistrées sur {monthLabel} pour tracer l&apos;évolution
              du solde : la courbe est masquée plutôt que montrée partielle.
            </Notice>
          </div>
        ) : monthBalances.length > 0 ? (
          <section className="mb-6 flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">Évolution du solde — {monthLabel}</h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Trois courbes, jour par jour : le solde enregistré (trait plein), les
                échéances du mois cumulées depuis zéro (pointillé bleu) et le simulé cumulé
                — le report simulé du mois précédent, le solde enregistré et ces échéances,
                salaire simulé et échéances de prêt compris (pointillé ambre), c&apos;est-à-dire
                le solde simulé de l&apos;échéancier, accumulé jour après jour. Le report
                reprend ce que la simulation avait déjà compté et que le compte n&apos;a pas
                reçu — échéances non tranchées, salaire simulé non enregistré et échéances de
                prêt du mois précédent — sans quoi la simulation repartirait chaque mois du
                solde enregistré et perdrait le mois d&apos;avant. L&apos;écart entre le
                solde enregistré et le simulé cumulé est exactement ce qui n&apos;est pas
                encore confirmé : rien de tout cela n&apos;entre dans un solde réel avant la
                décision.
              </p>
            </div>
            {monthBalances.map((balance) => (
              <MonthBalanceChart
                key={balance.currency}
                currency={balance.currency}
                opening={balance.opening.toNumber()}
                carryOver={balance.carryOver.toNumber()}
                previousMonthLabel={previousLabel}
                rows={balance.points.map((point) => ({
                  day: point.day,
                  label: DAY_MONTH_FORMAT.format(point.date),
                  recorded: point.recorded.toNumber(),
                  echeances: point.echeances.toNumber(),
                  simulated: point.projected.toNumber(),
                }))}
              />
            ))}
            {pendingOnlyCurrencies.length > 0 ? (
              <Notice tone="info">
                Aucune opération enregistrée en {pendingOnlyCurrencies.join(", ")} : le
                solde de départ est inconnu, donc aucune courbe n&apos;est tracée. Les
                échéances en attente de cette devise restent dans le tableau ci-dessous.
              </Notice>
            ) : null}
          </section>
        ) : (
          <p className="mb-6 text-xs text-zinc-500 dark:text-zinc-400">
            Aucune opération enregistrée en {monthLabel} : il n&apos;y a pas encore de
            solde à faire évoluer. Confirmer une échéance ci-dessous crée l&apos;opération
            et fait apparaître la courbe.
          </p>
        )}

        {pending.length === 0 && !salaryPending ? (
          <Notice tone="info">
            {entries.length === 0
              ? `Aucune série n'est définie : les échéances de ${monthLabel} apparaîtront ici dès qu'une série existera, ci-dessous.`
              : `Aucune échéance à traiter en ${monthLabel} : les séries ne couvrent pas ce mois, ou toutes ses échéances ont déjà reçu une décision.`}
          </Notice>
        ) : (
          <TableShell caption={`Échéances à traiter — ${monthLabel}`}>
            <thead>
              <tr>
                <th scope="col" className={thClass}>
                  Date
                </th>
                <th scope="col" className={thClass}>
                  Libellé
                </th>
                <th scope="col" className={thClass}>
                  Nature
                </th>
                <th scope="col" className={thClass}>
                  Compte
                </th>
                <th scope="col" className={thClass}>
                  Catégorie
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Montant
                </th>
                <th scope="col" className={thClass}>
                  Décision
                </th>
              </tr>
            </thead>
            <tbody>
              {salaryPending && salarySetting && salarySummary && lastClickedDay ? (
                <tr>
                  <td className={`${tdClass} whitespace-nowrap`}>
                    {formatDateOnly(lastClickedDay.date)}
                  </td>
                  <td className={tdClass}>
                    {SALARY_CATEGORY_NAME}
                    <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                      Simulé : {workDays.length} jour
                      {workDays.length > 1 ? "s" : ""} cliqué
                      {workDays.length > 1 ? "s" : ""}
                      {workedDayCount > 0
                        ? `, dont ${workedDayCount} travaillé${workedDayCount > 1 ? "s" : ""}`
                        : ""}
                    </span>
                  </td>
                  <td className={tdClass}>Recette</td>
                  <td className={tdClass}>{salaryAccounts[0]?.name ?? "—"}</td>
                  <td className={tdClass}>{SALARY_CATEGORY_NAME}</td>
                  <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                    {formatMoney({
                      amount: salarySummary.totalAmount,
                      currency: salarySetting.currency,
                    })}
                  </td>
                  <td className={tdClass}>
                    {salaryAccounts.length === 0 ? (
                      <span className="text-xs text-amber-700 dark:text-amber-300">
                        Aucun compte en {salarySetting.currency} : créez-en un dans
                        l&apos;onglet Opérations pour enregistrer la recette.
                      </span>
                    ) : (
                      <SalaryBookingRow
                        monthKey={monthKey}
                        accounts={salaryAccounts.map((account) => ({
                          id: account.id,
                          name: account.name,
                        }))}
                        defaultDate={toDateOnlyString(lastClickedDay.date)}
                      />
                    )}
                  </td>
                </tr>
              ) : null}

              {pending.map((occurrence) => {
                const entry = entriesById.get(occurrence.recurringId);
                if (!entry) {
                  // Unreachable in practice: a series is kept while one of its
                  // occurrences carries a decision, and a pending one is waiting for
                  // exactly that. Rendering nothing beats inventing a row.
                  return null;
                }

                const currency = currencyByAccount.get(entry.accountId) ?? DEFAULT_CURRENCY;
                const isLate = occurrence.date.getTime() < todayUTC;

                return (
                  <tr key={occurrence.id}>
                    <td className={`${tdClass} whitespace-nowrap`}>
                      {formatDateOnly(occurrence.date)}{" "}
                      {isLate ? <Badge tone="warning">En retard</Badge> : null}
                    </td>
                    <td className={tdClass}>{entry.label}</td>
                    <td className={tdClass}>{TYPE_LABELS[entry.type]}</td>
                    <td className={tdClass}>{entry.accountName}</td>
                    <td className={tdClass}>{entry.categoryName ?? "Sans catégorie"}</td>
                    <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                      {formatMoney({ amount: signedForecastAmount(entry.type, entry.amount), currency })}
                    </td>
                    <td className={tdClass}>
                      <OccurrenceActions occurrenceId={occurrence.id} label={entry.label} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              {[...pendingTotals.values()].map(({ currency, amount }) => (
                <tr key={currency}>
                  <th scope="row" colSpan={5} className={`${tdClass} text-right font-semibold`}>
                    Total en attente ({currency})
                  </th>
                  <td className={`${tdClass} whitespace-nowrap text-right font-semibold tabular-nums`}>
                    {formatMoney({ amount, currency })}
                  </td>
                  <td className={tdClass} />
                </tr>
              ))}
            </tfoot>
          </TableShell>
        )}

        {salarySetting && salaryBooking === null && lastClickedDay === null ? (
          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            Salaire — aucun jour cliqué en {monthLabel} : la prévision apparaîtra ici dès
            qu&apos;une journée sera planifiée.{" "}
            <Link
              href={`/budget?month=${monthKey}&tab=salary`}
              className="underline underline-offset-2"
            >
              Planifier dans Salaire
            </Link>
            .
          </p>
        ) : null}

        {decided.length > 0 || salaryBooking ? (
          <div className="mt-6 flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">
              Décisions de {monthLabel}
            </h3>

            <TableShell caption={`Décisions — ${monthLabel}`}>
              <thead>
                <tr>
                  <th scope="col" className={thClass}>
                    Date
                  </th>
                  <th scope="col" className={thClass}>
                    Libellé
                  </th>
                  <th scope="col" className={`${thClass} text-right`}>
                    Montant
                  </th>
                  <th scope="col" className={thClass}>
                    Décision
                  </th>
                  <th scope="col" className={thClass}>
                    Décidé le
                  </th>
                </tr>
              </thead>
              <tbody>
                {salaryBooking ? (
                  <tr>
                    <td className={`${tdClass} whitespace-nowrap`}>
                      {formatDateOnly(salaryBooking.operationDate)}
                    </td>
                    <td className={tdClass}>
                      {salaryBooking.label}
                      {" — "}
                      <Link
                        href={`/budget?month=${monthKey}&tab=operations&edit=${salaryBooking.id}`}
                        className="underline underline-offset-2"
                      >
                        voir l&apos;opération
                      </Link>
                    </td>
                    <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                      {formatMoney({
                        amount: salaryBooking.amount,
                        currency: salaryBooking.currency,
                      })}
                    </td>
                    <td className={tdClass}>
                      <Badge tone="positive">Confirmée</Badge>
                    </td>
                    <td className={`${tdClass} whitespace-nowrap`}>
                      {formatInstant(salaryBooking.createdAt)}
                    </td>
                  </tr>
                ) : null}

                {decided.map((occurrence) => {
                  const entry = entriesById.get(occurrence.recurringId);
                  if (!entry) {
                    return null;
                  }

                  const currency = currencyByAccount.get(entry.accountId) ?? DEFAULT_CURRENCY;

                  return (
                    <tr key={occurrence.id}>
                      <td className={`${tdClass} whitespace-nowrap`}>
                        {formatDateOnly(occurrence.date)}
                      </td>
                      <td className={tdClass}>
                        {entry.label}
                        {occurrence.status === "CONFIRMED" && occurrence.transactionId ? (
                          <>
                            {" — "}
                            <Link
                              href={`/budget?month=${monthKey}&tab=operations&edit=${occurrence.transactionId}`}
                              className="underline underline-offset-2"
                            >
                              voir l&apos;opération
                            </Link>
                          </>
                        ) : null}
                      </td>
                      <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                        {formatMoney({ amount: signedForecastAmount(entry.type, entry.amount), currency })}
                      </td>
                      <td className={tdClass}>
                        <Badge tone={STATUS_TONES[occurrence.status]}>
                          {OCCURRENCE_STATUS_LABELS[occurrence.status]}
                        </Badge>
                      </td>
                      <td className={`${tdClass} whitespace-nowrap`}>
                        {occurrence.decidedAt ? formatInstant(occurrence.decidedAt) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </TableShell>

            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Passée, écartée ou confirmée : chaque décision reste enregistrée avec sa
              date, et ne se réécrit pas.
            </p>
          </div>
        ) : null}
      </Card>

      {loans.length > 0 ? (
        <Card
          title={`Échéances de prêt — ${monthLabel}`}
          description="Ce que les prêts de l'espace coûtent ce mois-ci, calculé depuis leurs conditions : première échéance, jour de paiement, taux, durée et assurance. Lecture seule : un prêt n'est pas encore rattaché à un compte, donc rien n'est écrit dans le budget et aucune échéance ne se confirme ici."
        >
          {unscheduledLoans.length > 0 ? (
            <div className="mb-4">
              <Notice tone="warning">
                {unscheduledLoans.length === 1
                  ? `« ${unscheduledLoans[0].loan.label} » reste invisible : ${unscheduledLoans[0].reason}`
                  : `${unscheduledLoans.length} prêts restent invisibles, faute de première échéance : ${unscheduledLoans
                      .map(({ loan }) => `« ${loan.label} »`)
                      .join(", ")}.`}{" "}
                <Link href="/budget?tab=loans" className="underline underline-offset-2">
                  Compléter dans Prêts
                </Link>
                .
              </Notice>
            </div>
          ) : null}

          {monthLoanPayments.length === 0 ? (
            <Notice tone="info">
              Aucune échéance de prêt en {monthLabel} : soit aucun prêt ne couvre ce mois,
              soit leur terme est atteint, soit leur solde enregistré est à zéro.
            </Notice>
          ) : (
            <TableShell caption={`Échéances de prêt — ${monthLabel}`}>
              <thead>
                <tr>
                  <th scope="col" className={thClass}>
                    Date
                  </th>
                  <th scope="col" className={thClass}>
                    Prêt
                  </th>
                  <th scope="col" className={thClass}>
                    Nature
                  </th>
                  <th scope="col" className={`${thClass} text-right`}>
                    Montant
                  </th>
                  <th scope="col" className={thClass}>
                    Détail
                  </th>
                </tr>
              </thead>
              <tbody>
                {monthLoanPayments.map((payment) => (
                  <tr key={`${payment.loanId}|${toDateOnlyString(payment.date)}`}>
                    <td className={`${tdClass} whitespace-nowrap`}>
                      {formatDateOnly(payment.date)}
                    </td>
                    <td className={tdClass}>
                      {payment.label}{" "}
                      {payment.archived ? <Badge>Archivé</Badge> : null}
                    </td>
                    <td className={tdClass}>
                      {payment.interestOnly ? "Intérêts seuls (différé)" : "Amortissement"}
                    </td>
                    <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                      {payment.amount === null ? (
                        <span className="text-zinc-500 dark:text-zinc-400">
                          non renseigné
                        </span>
                      ) : (
                        formatMoney({ amount: payment.amount, currency: payment.currency })
                      )}
                    </td>
                    <td className={`${tdClass} text-xs text-zinc-500 dark:text-zinc-400`}>
                      {payment.instalment !== null && payment.insurance !== null ? (
                        <>
                          Mensualité{" "}
                          {formatMoney({
                            amount: payment.instalment,
                            currency: payment.currency,
                          })}{" "}
                          + assurance{" "}
                          {formatMoney({
                            amount: payment.insurance,
                            currency: payment.currency,
                          })}
                        </>
                      ) : (
                        <span className="text-amber-700 dark:text-amber-300">
                          {[
                            payment.instalment === null
                              ? "mensualité inconnue (taux ou durée non renseignés)"
                              : null,
                            payment.insurance === null
                              ? "assurance non renseignée"
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {[...loanTotals.entries()].map(([currency, amount]) => (
                  <tr key={currency}>
                    <th scope="row" colSpan={3} className={`${tdClass} text-right font-semibold`}>
                      Total des échéances de prêt ({currency})
                    </th>
                    <td
                      className={`${tdClass} whitespace-nowrap text-right font-semibold tabular-nums`}
                    >
                      {formatMoney({ amount, currency })}
                    </td>
                    <td className={tdClass} />
                  </tr>
                ))}
              </tfoot>
            </TableShell>
          )}

          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            Montant = mensualité (capital + intérêts) + assurance. Pendant un différé,
            seule l&apos;assurance et les intérêts sont dus. Un taux, une durée ou une
            assurance non renseignés laissent la part correspondante inconnue — jamais à
            zéro — et le total ne retient alors que la part connue. Si une série récurrente
            couvre déjà ce prêt, elle compte une seconde fois : supprimez-la pour ne compter
            qu&apos;une fois.
          </p>
        </Card>
      ) : null}

      <Card
        title="Séries récurrentes"
        description="Une série décrit une recette ou une dépense attendue — loyer, abonnement, taxe, salaire. Elle n'écrit rien dans le budget : chaque mois, elle alimente la liste des échéances à traiter, et le montant se confirme dans la devise du compte, sans conversion. Cadence mensuelle, trimestrielle ou annuelle."
      >
        {entryEditTargetIsHidden ? (
          <div className="mb-4">
            <Notice tone="warning">
              La série demandée n&apos;existe plus, ou ne fait pas partie de vos données :
              le formulaire reste en mode création.
            </Notice>
          </div>
        ) : null}

        {entryEditing ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm font-medium">
              Modifier la série « {entryEditing.label} »
            </p>
            <RecurringEntryForm
              key={entryEditing.id}
              accounts={accounts}
              categories={categories}
              defaultStartDate={`${monthKey}-01`}
              editing={toRecurringEntryFormInitialValues(entryEditing)}
              cancelHref={`/budget?month=${monthKey}&tab=forecast`}
            />
          </div>
        ) : (
          <RecurringEntryForm
            accounts={accounts}
            categories={categories}
            defaultStartDate={`${monthKey}-01`}
          />
        )}

        {entries.length === 0 ? (
          <div className="mt-4">
            <Notice tone="info">
              Aucune série pour le moment : la première créée fera apparaître ses
              échéances dans le mois affiché.
            </Notice>
          </div>
        ) : (
          <div className="mt-4">
            <TableShell caption="Séries récurrentes">
              <thead>
                <tr>
                  <th scope="col" className={thClass}>
                    Libellé
                  </th>
                  <th scope="col" className={thClass}>
                    Nature
                  </th>
                  <th scope="col" className={`${thClass} text-right`}>
                    Montant
                  </th>
                  <th scope="col" className={thClass}>
                    Fréquence
                  </th>
                  <th scope="col" className={thClass}>
                    Compte
                  </th>
                  <th scope="col" className={thClass}>
                    Catégorie
                  </th>
                  <th scope="col" className={thClass}>
                    Début
                  </th>
                  <th scope="col" className={thClass}>
                    Fin
                  </th>
                  <th scope="col" className={thClass}>
                    Action
                  </th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => {
                  const currency = currencyByAccount.get(entry.accountId) ?? DEFAULT_CURRENCY;

                  return (
                    <tr
                      key={entry.id}
                      className={
                        entryEditing?.id === entry.id
                          ? "bg-amber-50 dark:bg-amber-950/30"
                          : undefined
                      }
                    >
                      <td className={tdClass}>{entry.label}</td>
                      <td className={tdClass}>{TYPE_LABELS[entry.type]}</td>
                      <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                        {formatMoney({ amount: signedForecastAmount(entry.type, entry.amount), currency })}
                      </td>
                      <td className={tdClass}>
                        {RECURRENCE_FREQUENCY_LABELS[entry.frequency]}
                      </td>
                      <td className={tdClass}>{entry.accountName}</td>
                      <td className={tdClass}>{entry.categoryName ?? "Sans catégorie"}</td>
                      <td className={`${tdClass} whitespace-nowrap`}>
                        {formatDateOnly(entry.startDate)}
                      </td>
                      <td className={`${tdClass} whitespace-nowrap`}>
                        {entry.endDate ? formatDateOnly(entry.endDate) : "—"}
                      </td>
                      <td className={tdClass}>
                        <div className="flex flex-col items-start gap-1">
                          <Link
                            href={`/budget?month=${monthKey}&tab=forecast&editRecurring=${entry.id}`}
                            className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                          >
                            Modifier
                          </Link>
                          <DeleteRecurringButton entryId={entry.id} label={entry.label} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </TableShell>

            <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
              Supprimer une série sans décision la retire avec ses échéances en attente ;
              une série qui porte déjà des échéances traitées est conservée pour l&apos;audit
              et s&apos;arrête par sa date de fin.
            </p>
          </div>
        )}
      </Card>

      <Card
        title="Échéancier des 6 prochains mois"
        description="Échéances à venir des séries, calculées depuis le calendrier, salaire compris : la simulation des jours cliqués dans Salaire (« simulé »), ou le montant déjà enregistré (« enregistré »). Les échéances de prêt y entrent aussi, d'après leurs conditions, et restent lisibles dans la colonne « Dont prêt ». Rien n'est matérialisé d'avance, un mois sans jour cliqué n'affiche aucun salaire — jamais un zéro — et aucune devise n'est convertie."
      >
        {monthPlans.every((plan) => plan.totals.length === 0) ? (
          <Notice tone="info">
            Aucune série, aucun jour de salaire cliqué et aucune échéance de prêt :
            l&apos;échéancier se remplira dès la première série définie, dès que des jours
            seront planifiés dans Salaire, ou dès qu&apos;un prêt aura une première échéance.
          </Notice>
        ) : (
          <>
          <TableShell caption="Échéancier des 6 prochains mois">
            <thead>
              <tr>
                <th scope="col" className={thClass}>
                  Mois
                </th>
                <th scope="col" className={thClass}>
                  Devise
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Recettes prévues
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Dont salaire
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Dont prêt
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Dépenses prévues
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Solde
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Solde simulé
                </th>
                <th scope="col" className={`${thClass} text-right`}>
                  Échéances
                </th>
              </tr>
            </thead>
            <tbody>
              {monthPlans.map((upcoming) =>
                upcoming.totals.length === 0 ? (
                  <tr key={upcoming.key}>
                    <td className={tdClass}>{upcoming.label}</td>
                    <td className={`${tdClass} text-zinc-500 dark:text-zinc-400`} colSpan={8}>
                      Aucune échéance prévue
                    </td>
                  </tr>
                ) : (
                  upcoming.totals.map((totals) => {
                    const balance =
                      balancesByMonth.get(upcoming.key)?.get(totals.currency) ?? null;
                    const loanAmount = upcoming.loans.get(totals.currency) ?? null;

                    return (
                    <tr key={`${upcoming.key}|${totals.currency}`}>
                      <td className={tdClass}>{upcoming.label}</td>
                      <td className={tdClass}>{totals.currency}</td>
                      <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                        {formatMoney({ amount: totals.income, currency: totals.currency })}
                      </td>
                      <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                        {upcoming.salary !== null && upcoming.salary.currency === totals.currency ? (
                          <>
                            {formatMoney({
                              amount: upcoming.salary.amount,
                              currency: upcoming.salary.currency,
                            })}
                            <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                              {upcoming.salary.status === "CONFIRMED"
                                ? "enregistré"
                                : "simulé"}
                            </span>
                          </>
                        ) : (
                          <span className="text-zinc-500 dark:text-zinc-400">—</span>
                        )}
                      </td>
                      <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                        {loanAmount !== null ? (
                          formatMoney({ amount: loanAmount, currency: totals.currency })
                        ) : (
                          <span className="text-zinc-500 dark:text-zinc-400">—</span>
                        )}
                      </td>
                      <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                        {formatMoney({ amount: totals.expenses, currency: totals.currency })}
                      </td>
                      <td
                        className={`${tdClass} whitespace-nowrap text-right tabular-nums ${
                          totals.net.isNegative() ? "text-rose-700 dark:text-rose-400" : ""
                        }`}
                      >
                        {formatMoney({ amount: totals.net, currency: totals.currency })}
                      </td>
                      <td className={`${tdClass} whitespace-nowrap text-right tabular-nums`}>
                        {balance !== null ? (
                          formatMoney({ amount: balance, currency: totals.currency })
                        ) : (
                          <span className="text-zinc-500 dark:text-zinc-400">—</span>
                        )}
                      </td>
                      <td className={`${tdClass} text-right tabular-nums`}>{totals.count}</td>
                    </tr>
                    );
                  })
                ),
              )}
            </tbody>
          </TableShell>

            <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
              Solde simulé : cumul enregistré de la devise avant la période, report simulé
              du mois affiché compris (ses échéances non tranchées et son salaire simulé),
              avancé mois par mois par les opérations déjà saisies et les mouvements prévus
              — chaque mouvement ne compte qu&apos;une fois, échéances de prêt comprises.
              « — » : aucune opération enregistrée dans cette devise, un solde inconnu
              n&apos;est pas un zéro ; ou aucune échéance de prêt pour la colonne « Dont
              prêt ».
            </p>
            {simulatedBalances === null ? (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                Lecture de la période tronquée (trop d&apos;opérations) : le solde simulé
                n&apos;est pas calculé, plutôt que calculé à moitié.
              </p>
            ) : null}
          </>
        )}
      </Card>
    </>
  );
}
