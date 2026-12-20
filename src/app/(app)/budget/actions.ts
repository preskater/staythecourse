"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import {
  invalidResult,
  isUniqueConstraintError,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { requireModule } from "@/lib/auth/guard";
import { formatMonthLabel, monthRange, parseMonthKey, shiftMonthKey } from "@/lib/dates";
import type { Currency } from "@/lib/money";
import { recordIdInput } from "@/lib/validation";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { hasModule } from "@/modules/catalog/catalog";
import { canManageCategories, hasPermission } from "@/modules/identity/permissions";
import { listMemberships } from "@/modules/identity/repository";
import { appliedRecordScope, viewerOf, type Viewer } from "@/modules/identity/scope";
import {
  accountArchiveSchema,
  accountInputSchema,
  accountUpdateSchema,
  budgetCopySchema,
  budgetInputSchema,
  budgetMonthKey,
  budgetUpdateSchema,
  categoryInputSchema,
  categoryMergeSchema,
  categoryUpdateSchema,
  DUPLICATE_BUDGET_MESSAGE,
  reconciliationInputSchema,
  transactionFormSchema,
  transactionUpdateSchema,
  transferInputSchema,
  type CategorySummary,
  type ValidatedBudgetInput,
} from "@/modules/budget/domain";
import {
  copyBudgets,
  countAccountTransactions,
  countCategoryReferences,
  createAccount,
  createBudget,
  createCategory,
  createTransaction,
  createTransferGroup,
  createWorkDay,
  deleteBudget,
  deleteCategory,
  deleteTransaction,
  deleteWorkDay,
  ensureCategory,
  findAccount,
  findBudget,
  findBudgetByPeriod,
  findCategory,
  findManagedAccount,
  findSalarySetting,
  findTransaction,
  findTransactionByExternalRef,
  findWorkDay,
  listSalaryRates,
  listWorkDays,
  mergeCategories,
  setAccountArchived,
  setTransactionReconciled,
  updateAccount,
  updateBudget,
  updateCategory,
  updateTransaction,
  updateWorkDay,
  upsertSalaryRate,
  upsertSalarySetting,
} from "@/modules/budget/repository";
import {
  adjustWorkDayHours,
  computeSalarySummary,
  DUPLICATE_SALARY_BOOKING_MESSAGE,
  nextWorkDayState,
  noSalaryRateMessage,
  resolveSalaryRate,
  SALARY_CATEGORY_NAME,
  salaryBookingInputSchema,
  salaryBookingRef,
  salarySettingInputSchema,
  workDayHoursInputSchema,
  workDayInputSchema,
} from "@/modules/budget/salary";
import { resolveTransactionInput } from "@/modules/budget/transactions";
import { defaultTransferLabels, transferLegEditRefusedReason } from "@/modules/budget/transfers";
import {
  WORKSPACE_TRANSFER_FLOW_LABELS,
  workspaceTransferDirection,
  workspaceTransferInputSchema,
  workspaceTransferKindsError,
  workspaceTransferSourceSide,
} from "@/modules/budget/workspace-transfers";
import {
  createWorkspaceTransfer,
  deleteWorkspaceTransfer,
  findWorkspaceTransfer,
  listWorkspaceTransferLegs,
  type WorkspaceTransferLeg,
  type WorkspaceTransferRecord,
} from "@/modules/budget/workspace-transfers.repository";
import { findCashflowLinkedToTransaction } from "@/modules/real-estate/repository";
import { expenseSimulationSchema } from "@/modules/budget/simulation";
import {
  serializeSimulationResult,
  type SerializedSimulationResult,
} from "@/modules/budget/simulation-contract";
import { runExpenseSimulation } from "@/modules/budget/simulation-service";

/**
 * Write Server Actions for the budget module.
 *
 * Authorisation is checked here, on the server, before anything else: a Server
 * Action is a public endpoint. The same zod schema that drives the form validates
 * the payload again, and every identifier it carries is looked up for the
 * signed-in owner, so a replayed request cannot reach another account.
 */

export async function createAccountAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = accountInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let accountId: string;
  try {
    const account = await createAccount({
      workspaceId: user.workspace.id,
      userId: user.id,
      scope: parsed.data.scope,
      name: parsed.data.name,
      type: parsed.data.type,
      currency: parsed.data.currency,
      lowBalanceThreshold: parsed.data.lowBalanceThreshold,
    });
    accountId = account.id;
  } catch (error) {
    return unexpectedResult("createAccount", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "account.create",
    entityType: "ACCOUNT",
    entityId: accountId,
    outcome: "SUCCESS",
    metadata: { scope: parsed.data.scope },
  });

  revalidatePath("/budget");
  return { status: "ok" };
}

export async function createCategoryAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = categoryInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    await createCategory({
      workspaceId: user.workspace.id,
      name: parsed.data.name,
      kind: parsed.data.kind,
    });
  } catch (error) {
    return unexpectedResult("createCategory", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

export async function createTransactionAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = transactionFormSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  const resolved = await resolveTransactionInput(viewerOf(user), input);
  if (!resolved.ok) {
    return resolved.result;
  }

  let transactionId: string;
  try {
    const created = await createTransaction({
      workspaceId: user.workspace.id,
      userId: user.id,
      scope: input.scope,
      accountId: resolved.account.id,
      categoryId: input.categoryId,
      type: input.type,
      label: input.label,
      amount: input.amount,
      currency: resolved.account.currency,
      operationDate: input.operationDate,
      notes: input.notes,
      // Imports set this to the source identifier of the record; a manual entry
      // has no source, so the uniqueness rule never blocks it.
      externalRef: null,
    });
    transactionId = created.id;
  } catch (error) {
    return unexpectedResult("createTransaction", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "transaction.create",
    entityType: "TRANSACTION",
    entityId: transactionId,
    outcome: "SUCCESS",
    metadata: { type: input.type, currency: resolved.account.currency, scope: input.scope },
  });

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return { status: "ok" };
}

export type ExpenseSimulationActionResult =
  | { status: "ok"; simulation: SerializedSimulationResult }
  | Extract<ActionResult, { status: "invalid" | "error" }>;

/**
 * A read-only scenario. It goes through the same authorisation and validation as a
 * write, because a Server Action is a public endpoint, but it never revalidates a
 * path: no row changed.
 */
export async function simulateExpenseAction(
  values: unknown,
): Promise<ExpenseSimulationActionResult> {
  const user = await requireModule("budget", "read");
  const parsed = expenseSimulationSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error) as ExpenseSimulationActionResult;
  }

  try {
    const outcome = await runExpenseSimulation({
      viewer: viewerOf(user),
      values: parsed.data,
    });

    if (!outcome.ok) {
      return rejectedResult(
        outcome.field,
        outcome.message,
      ) as ExpenseSimulationActionResult;
    }

    return {
      status: "ok",
      simulation: serializeSimulationResult(outcome.result),
    };
  } catch (error) {
    return unexpectedResult("simulateExpense", error) as ExpenseSimulationActionResult;
  }
}

/**
 * Edits one transaction in place.
 *
 * Same rules as the creation, plus one of its own: the row must still exist and belong
 * to the signed-in owner. Correcting a line matters more than it looks — deleting it and
 * typing it again would drop the link a property cashflow holds on it, and move the date
 * of a correction nobody asked to recreate.
 */
export async function updateTransactionAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = transactionUpdateSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  const resolved = await resolveTransactionInput(viewerOf(user), input);
  if (!resolved.ok) {
    return resolved.result;
  }

  let existingScope: "PRIVATE" | "SHARED" | "READ_ONLY" = "PRIVATE";
  let existingCanChangeScope = false;

  try {
    // A leg of a linked transfer is one half of a movement: correcting it alone would
    // let the two halves diverge. The action refuses and names the way out.
    const existing = await findTransaction(viewerOf(user), input.id);
    if (!existing) {
      return rejectedResult(
        "id",
        "Opération introuvable : elle a peut-être été supprimée entre-temps.",
      );
    }

    const grouped = transferLegEditRefusedReason(existing.transferGroupId);
    if (grouped) {
      return rejectedResult("id", grouped);
    }

    existingScope = existing.scope;
    existingCanChangeScope = existing.canChangeScope;

    const updated = await updateTransaction(viewerOf(user), input.id, {
      accountId: resolved.account.id,
      categoryId: input.categoryId,
      type: input.type,
      label: input.label,
      amount: input.amount,
      currency: resolved.account.currency,
      operationDate: input.operationDate,
      notes: input.notes,
      scope: input.scope,
    });

    if (!updated) {
      return rejectedResult(
        "id",
        "Opération introuvable : elle a peut-être été supprimée entre-temps.",
      );
    }
  } catch (error) {
    return unexpectedResult("updateTransaction", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "transaction.update",
    entityType: "TRANSACTION",
    entityId: input.id,
    outcome: "SUCCESS",
    metadata: {
      type: input.type,
      currency: resolved.account.currency,
      scope: appliedRecordScope(
        { scope: existingScope, canChangeScope: existingCanChangeScope },
        input.scope,
      ),
    },
  });

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return { status: "ok" };
}

/**
 * Removes one transaction.
 *
 * A deliberate refusal before a deliberate deletion: a transaction linked to a
 * property cashflow cannot be removed here. The schema would null the link, leaving
 * the cashflow with neither an amount nor a transaction, which is precisely the state
 * `resolveCashflowAmount` throws on — the property page would then fail for a row the
 * owner can no longer see. Naming the property is more useful than a crash later.
 */
export async function deleteTransactionAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = recordIdInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const viewer = viewerOf(user);
  const transactionId = parsed.data.id;

  let grouped = false;
  let deletedScope: "PRIVATE" | "SHARED" | "READ_ONLY" = "PRIVATE";
  let crossWorkspace: {
    transfer: WorkspaceTransferRecord;
    legs: WorkspaceTransferLeg[];
  } | null = null;

  try {
    const existing = await findTransaction(viewer, transactionId);
    deletedScope = existing?.scope ?? "PRIVATE";

    if (existing?.transferGroupId) {
      const transfer = await findWorkspaceTransfer(viewer, existing.transferGroupId);
      if (transfer) {
        // A typed pair spans two workspaces: only someone who can write in both may
        // delete it, and both legs must be free of property cashflow links first.
        const otherWorkspaceId =
          transfer.fromWorkspaceId === viewer.workspaceId
            ? transfer.toWorkspaceId
            : transfer.fromWorkspaceId;
        const memberships = await listMemberships(user.id);
        const other = memberships.find((membership) => membership.id === otherWorkspaceId);
        if (
          !other ||
          !hasPermission(other.role, "write") ||
          !hasModule(other, "budget")
        ) {
          return rejectedResult(
            "id",
            "Ce virement entre espaces ne peut être supprimé que par un membre disposant du droit d'écriture dans les deux espaces.",
          );
        }

        const legs = await listWorkspaceTransferLegs(viewer, transfer.id);
        if (legs.length !== 2) {
          return rejectedResult(
            "id",
            "Virement entre espaces introuvable : il a peut-être déjà été supprimé.",
          );
        }

        for (const leg of legs) {
          const linked = await findCashflowLinkedToTransaction(
            { workspaceId: leg.workspaceId, userId: user.id },
            leg.id,
          );
          if (linked) {
            return rejectedResult(
              "id",
              `Cette opération est rattachée au flux du bien « ${linked.propertyName} ». Supprimez d'abord ce flux dans Immobilier.`,
            );
          }
        }

        crossWorkspace = { transfer, legs };
      }
    }

    if (crossWorkspace) {
      const outcome = await deleteWorkspaceTransfer(viewer, crossWorkspace.transfer.id);
      if (!outcome.deleted) {
        return rejectedResult(
          "id",
          "Virement entre espaces introuvable : il a peut-être déjà été supprimé.",
        );
      }
      grouped = true;
    } else {
      const link = await findCashflowLinkedToTransaction(viewer, transactionId);
      if (link) {
        return rejectedResult(
          "id",
          `Cette opération est rattachée au flux du bien « ${link.propertyName} ». Supprimez d'abord ce flux dans Immobilier.`,
        );
      }

      const outcome = await deleteTransaction(viewer, transactionId);
      if (!outcome.deleted) {
        return rejectedResult(
          "id",
          "Opération introuvable : elle a peut-être déjà été supprimée.",
        );
      }
      grouped = outcome.grouped;
    }
  } catch (error) {
    return unexpectedResult("deleteTransaction", error);
  }

  if (crossWorkspace) {
    for (const leg of crossWorkspace.legs) {
      await recordAuditEventSafely({
        workspaceId: leg.workspaceId,
        actorId: user.id,
        action: "transaction.workspace_transfer_delete",
        entityType: "TRANSFER",
        entityId: crossWorkspace.transfer.id,
        outcome: "SUCCESS",
        metadata: {
          flow: crossWorkspace.transfer.flow,
          side: leg.workspaceId === crossWorkspace.transfer.fromWorkspaceId ? "source" : "destination",
          scope: leg.scope,
        },
      });
    }
  } else {
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "transaction.delete",
      entityType: "TRANSACTION",
      entityId: transactionId,
      outcome: "SUCCESS",
      metadata: { grouped, scope: deletedScope },
    });
  }

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return {
    status: "ok",
    ...(crossWorkspace
      ? {
          message:
            "Virement entre espaces supprimé : ses deux mouvements ont été retirés de leurs espaces respectifs.",
        }
      : grouped
        ? { message: "Virement supprimé : ses deux mouvements ont été retirés ensemble." }
        : {}),
  };
}

/**
 * Validation shared by the creation and the edition of a budget.
 *
 * Two things must hold before anything is written: the category belongs to the owner,
 * and the (category, month, currency) period is still free. `excludeBudgetId` keeps an
 * edition's own row out of the duplicate check, so correcting only the amount is not a
 * collision with itself.
 *
 * The pre-check is not a race guard: two requests can cross between the read and the
 * write, and the unique index is what refuses the second one. It is there so the
 * ordinary duplicate arrives as a readable field error without a database exception.
 */
async function resolveBudgetInput(
  viewer: Viewer,
  input: Omit<ValidatedBudgetInput, "scope"> & { scope?: ValidatedBudgetInput["scope"] },
  options: { excludeBudgetId?: string } = {},
): Promise<{ ok: true; category: CategorySummary } | { ok: false; result: ActionResult }> {
  const category = await findCategory(viewer.workspaceId, input.categoryId);
  if (!category) {
    return { ok: false, result: rejectedResult("categoryId", "Catégorie introuvable.") };
  }

  const duplicate = await findBudgetByPeriod(viewer, {
    categoryId: category.id,
    year: input.month.year,
    month: input.month.month,
    currency: input.currency,
  });

  if (duplicate && duplicate.id !== options.excludeBudgetId) {
    return { ok: false, result: rejectedResult("categoryId", DUPLICATE_BUDGET_MESSAGE) };
  }

  return { ok: true, category };
}

export async function createBudgetAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = budgetInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  const resolved = await resolveBudgetInput(viewerOf(user), input);
  if (!resolved.ok) {
    return resolved.result;
  }

  let budgetId: string;
  try {
    const budget = await createBudget({
      workspaceId: user.workspace.id,
      userId: user.id,
      scope: input.scope,
      categoryId: resolved.category.id,
      year: input.month.year,
      month: input.month.month,
      currency: input.currency,
      amount: input.amount,
    });
    budgetId = budget.id;
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return rejectedResult("categoryId", DUPLICATE_BUDGET_MESSAGE);
    }

    return unexpectedResult("createBudget", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "budget.create",
    entityType: "BUDGET",
    entityId: budgetId,
    outcome: "SUCCESS",
    metadata: { scope: input.scope },
  });

  revalidatePath("/budget");
  return { status: "ok" };
}

/** Edits one monthly budget in place; same rules as the creation. */
export async function updateBudgetAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = budgetUpdateSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  const resolved = await resolveBudgetInput(viewerOf(user), input, { excludeBudgetId: input.id });
  if (!resolved.ok) {
    return resolved.result;
  }

  try {
    const existing = await findBudget(viewerOf(user), input.id);
    if (!existing) {
      return rejectedResult(
        "id",
        "Budget introuvable : il a peut-être été supprimé entre-temps.",
      );
    }

    const updated = await updateBudget(viewerOf(user), input.id, {
      categoryId: resolved.category.id,
      year: input.month.year,
      month: input.month.month,
      currency: input.currency,
      amount: input.amount,
      scope: input.scope,
    });

    if (!updated) {
      return rejectedResult(
        "id",
        "Budget introuvable : il a peut-être été supprimé entre-temps.",
      );
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "budget.update",
      entityType: "BUDGET",
      entityId: input.id,
      outcome: "SUCCESS",
      metadata: { scope: appliedRecordScope(existing, input.scope) },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return rejectedResult("categoryId", DUPLICATE_BUDGET_MESSAGE);
    }

    return unexpectedResult("updateBudget", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/** Removes one monthly budget. The two-step confirmation lives in the client component. */
export async function deleteBudgetAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = recordIdInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const existing = await findBudget(viewerOf(user), parsed.data.id);
    if (!existing) {
      return rejectedResult("id", "Budget introuvable : il a peut-être déjà été supprimé.");
    }

    const deleted = await deleteBudget(viewerOf(user), parsed.data.id);
    if (!deleted) {
      return rejectedResult("id", "Budget introuvable : il a peut-être déjà été supprimé.");
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "budget.delete",
      entityType: "BUDGET",
      entityId: parsed.data.id,
      outcome: "SUCCESS",
      metadata: { scope: existing.scope },
    });
  } catch (error) {
    return unexpectedResult("deleteBudget", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/**
 * Saves the simulator: the displayed month's hourly rate, plus the two global options.
 *
 * The rate is a **change point** — it applies from the submitted month on, until the
 * next entry — so a row is only written when the month's resolved rate actually changes:
 * editing the day length must not sprinkle redundant rows. Only the rate is stored; the
 * weekly and monthly figures shown next to it are derived at render time (see
 * `salaryEquivalents`).
 */
export async function saveSalarySettingAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = salarySettingInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const { year, month } = parsed.data.month;

  let wroteRate = false;
  try {
    const rates = await listSalaryRates(user.workspace.id);
    const current = resolveSalaryRate(rates, year, month);

    if (!current || !current.hourlyRate.equals(parsed.data.hourlyRate)) {
      await upsertSalaryRate({
        workspaceId: user.workspace.id,
        year,
        month,
        hourlyRate: parsed.data.hourlyRate,
      });
      wroteRate = true;
    }

    await upsertSalarySetting({
      workspaceId: user.workspace.id,
      hoursPerDay: parsed.data.hoursPerDay,
      currency: parsed.data.currency,
    });
  } catch (error) {
    return unexpectedResult("saveSalarySetting", error);
  }

  if (wroteRate) {
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "rate.write",
      entityType: "SALARY_RATE",
      entityId: `${year}-${String(month).padStart(2, "0")}`,
      outcome: "SUCCESS",
      metadata: { year, month, currency: parsed.data.currency },
    });
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/**
 * One click on the salary calendar.
 *
 * The cycle is the feature: the first click plans the day with the configured day
 * length, the second marks it really worked, the third removes it. The current state is
 * read here rather than accepted from the browser, so a replayed payload cannot skip a
 * level; the unique constraint on (owner, date) keeps a crossed request from creating
 * two rows.
 */
export async function cycleWorkDayAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = workDayInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const date = parsed.data.date;

  try {
    const [setting, current, rates] = await Promise.all([
      findSalarySetting(user.workspace.id),
      findWorkDay(user.workspace.id, date),
      listSalaryRates(user.workspace.id),
    ]);

    if (!setting) {
      return rejectedResult(
        "date",
        "Renseignez d'abord le taux horaire et les heures par jour : ils transforment les jours cliqués en montants.",
      );
    }

    const next = nextWorkDayState(current?.status ?? null);

    if (next === "REMOVE") {
      await deleteWorkDay(user.workspace.id, date);
    } else if (current === null) {
      // Planning a day needs the month's rate: without one, the day could never produce
      // an amount, and the calendar would lead nowhere.
      const monthOfDay = date.getUTCMonth() + 1;
      const rate = resolveSalaryRate(rates, date.getUTCFullYear(), monthOfDay);
      if (!rate) {
        return rejectedResult(
          "date",
          noSalaryRateMessage(date.getUTCFullYear(), monthOfDay),
        );
      }

      await createWorkDay({
        workspaceId: user.workspace.id,
        date,
        status: next,
        // The configured day length is copied onto the day: editing the setting later
        // must not rewrite days that were already planned.
        hours: setting.hoursPerDay,
      });
    } else {
      await updateWorkDay(user.workspace.id, date, { status: next });
    }
  } catch (error) {
    return unexpectedResult("cycleWorkDay", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/** Half-hour adjustment of one planned or worked day. */
export async function adjustWorkDayHoursAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = workDayHoursInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const { date, direction } = parsed.data;

  try {
    const current = await findWorkDay(user.workspace.id, date);
    if (!current) {
      return rejectedResult("date", "Ce jour n'est plus dans le calendrier : rechargez la page.");
    }

    const nextHours = adjustWorkDayHours(current.hours, direction);
    // At a bound the value does not move: no write, but still a success, so a button
    // that has nothing left to do never looks like an error.
    if (!nextHours.equals(current.hours)) {
      await updateWorkDay(user.workspace.id, date, { hours: nextHours });
    }
  } catch (error) {
    return unexpectedResult("adjustWorkDayHours", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/**
 * Turns the month's simulated hours into one real income entry.
 *
 * The booking is the only way the simulation writes into the accounts, and it does so on
 * the owner's explicit click: the amount is recomputed here from the month's clicked days
 * — planned and worked, each counted once (never taken from the browser) — the account
 * must be in the salary currency (no conversion), and the « Salaire » category is created
 * if the owner never made one. The Prévisions tab shows the same prévision and calls this
 * same action, so both doors record the same figure. The entry carries a stable import
 * reference (`salary:2026-10`), so the unique constraint makes a second attempt for the
 * same month fail instead of silently doubling the income; the pre-check lets the tabs
 * show the recorded entry instead of the button.
 */
export async function bookSalaryAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = salaryBookingInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const { month, accountId, date } = parsed.data;

  let transactionId: string;
  let salaryCurrency: Currency;
  try {
    const [setting, account, rates] = await Promise.all([
      findSalarySetting(user.workspace.id),
      findAccount(viewerOf(user), accountId),
      listSalaryRates(user.workspace.id),
    ]);

    if (!setting) {
      return rejectedResult(
        "accountId",
        "Renseignez d'abord le taux horaire et les heures par jour : ils transforment les heures en montants.",
      );
    }

    const rate = resolveSalaryRate(rates, month.year, month.month);
    if (!rate) {
      return rejectedResult("accountId", noSalaryRateMessage(month.year, month.month));
    }

    if (!account) {
      return rejectedResult("accountId", "Compte introuvable.");
    }

    if (account.currency !== setting.currency) {
      return rejectedResult(
        "accountId",
        `Le salaire est en ${setting.currency} : choisissez un compte dans cette devise, aucune conversion n'est faite.`,
      );
    }
    salaryCurrency = account.currency;

    const reference = salaryBookingRef(month.year, month.month);
    const existing = await findTransactionByExternalRef(viewerOf(user), reference);
    if (existing) {
      return rejectedResult("accountId", DUPLICATE_SALARY_BOOKING_MESSAGE);
    }

    const range = monthRange(month.year, month.month);
    const workDays = await listWorkDays(user.workspace.id, { from: range.start, to: range.end });
    const summary = computeSalarySummary(workDays, rate.hourlyRate);

    if (summary.totalAmount.isZero()) {
      return rejectedResult(
        "date",
        "Aucun jour cliqué sur ce mois : il n'y a rien à enregistrer.",
      );
    }

    const category = await ensureCategory({
      workspaceId: user.workspace.id,
      name: SALARY_CATEGORY_NAME,
      kind: "INCOME",
    });

    const created = await createTransaction({
      workspaceId: user.workspace.id,
      userId: user.id,
      scope: "PRIVATE",
      accountId: account.id,
      categoryId: category.id,
      type: "INCOME",
      // Simulated hours × rate (planned + worked, each day once), positive: the sign
      // rule for an income holds.
      label: `Salaire ${formatMonthLabel(month.year, month.month)}`,
      amount: summary.totalAmount,
      currency: account.currency,
      operationDate: date,
      notes: null,
      externalRef: reference,
    });
    transactionId = created.id;
  } catch (error) {
    // The unique index is the race guard for two clicks crossing between the pre-check
    // and the write; it answers with the same message as the pre-check.
    if (isUniqueConstraintError(error)) {
      return rejectedResult("accountId", DUPLICATE_SALARY_BOOKING_MESSAGE);
    }

    return unexpectedResult("bookSalary", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "transaction.salary_book",
    entityType: "TRANSACTION",
    entityId: transactionId,
    outcome: "SUCCESS",
    metadata: {
      month: `${month.year}-${String(month.month).padStart(2, "0")}`,
      currency: salaryCurrency,
      scope: "PRIVATE",
    },
  });

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return { status: "ok" };
}

/**
 * Renames an account, or moves it between types.
 *
 * The currency may only change while the account holds no transaction: existing rows
 * keep the currency they were written in and the app never converts, so changing it
 * under history would make the account and its own past contradict each other. An
 * archived account can still be renamed — restoring it is a separate tick.
 */
export async function updateAccountAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = accountUpdateSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  try {
    const account = await findManagedAccount(viewerOf(user), input.id);
    if (!account) {
      return rejectedResult("id", "Compte introuvable : il a peut-être été supprimé entre-temps.");
    }

    if (input.currency !== account.currency) {
      const transactionCount = await countAccountTransactions(viewerOf(user), account.id);
      if (transactionCount > 0) {
        return rejectedResult(
          "currency",
          `Ce compte porte des opérations en ${account.currency} : sa devise ne peut plus changer, aucune conversion n'est faite.`,
        );
      }
    }

    const updated = await updateAccount(viewerOf(user), input.id, {
      name: input.name,
      type: input.type,
      currency: input.currency,
      lowBalanceThreshold: input.lowBalanceThreshold,
      scope: input.scope,
    });

    if (!updated) {
      return rejectedResult("id", "Compte introuvable : il a peut-être été supprimé entre-temps.");
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "account.update",
      entityType: "ACCOUNT",
      entityId: input.id,
      outcome: "SUCCESS",
      metadata: { scope: appliedRecordScope(account, input.scope) },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return rejectedResult("name", "Un compte porte déjà ce nom.");
    }

    return unexpectedResult("updateAccount", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/**
 * Archives or restores an account — never a deletion.
 *
 * An archived account disappears from the entry forms and from the alert engine, while
 * its history stays readable and its transactions keep their dates. Restoring only
 * clears the stamp.
 */
export async function setAccountArchivedAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = accountArchiveSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const account = await findManagedAccount(viewerOf(user), parsed.data.id);
    if (!account) {
      return rejectedResult("id", "Compte introuvable : il a peut-être été supprimé entre-temps.");
    }

    const updated = await setAccountArchived(viewerOf(user), parsed.data.id, parsed.data.archived);
    if (!updated) {
      return rejectedResult("id", "Compte introuvable : il a peut-être été supprimé entre-temps.");
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "account.archive",
      entityType: "ACCOUNT",
      entityId: parsed.data.id,
      outcome: "SUCCESS",
      metadata: { scope: account.scope, archived: parsed.data.archived },
    });
  } catch (error) {
    return unexpectedResult("setAccountArchived", error);
  }

  revalidatePath("/budget");
  return {
    status: "ok",
    message: parsed.data.archived
      ? "Compte archivé : il n'apparaît plus dans les formulaires de saisie, son historique reste lisible."
      : "Compte réactivé : il réapparaît dans les formulaires de saisie.",
  };
}

/**
 * Renames a category, or moves it between kinds.
 *
 * The kind may only change while nothing references the category — a transaction, a
 * budget or a recurring series. Its kind is what every report reads to decide which side
 * of the ledger the row lands on; moving it under history would silently re-label the
 * past, so the action refuses and points at merging instead.
 */
export async function updateCategoryAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  // Categories are the household's shared vocabulary: changing one rewrites every
  // member's rows, private ones included (M8-02).
  if (!canManageCategories(user.workspace.role)) {
    notFound();
  }

  const parsed = categoryUpdateSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  try {
    const category = await findCategory(user.workspace.id, input.id);
    if (!category) {
      return rejectedResult("id", "Catégorie introuvable : elle a peut-être été supprimée entre-temps.");
    }

    if (input.kind !== category.kind) {
      const references = await countCategoryReferences(user.workspace.id, category.id);
      const total = references.transactions + references.budgets + references.recurring;

      if (total > 0) {
        return rejectedResult(
          "kind",
          "Cette catégorie est utilisée par des opérations, des budgets ou des séries : son type ne peut pas changer sans déplacer son histoire du mauvais côté. Fusionnez-la plutôt vers une catégorie du bon type.",
        );
      }
    }

    const updated = await updateCategory(user.workspace.id, input.id, {
      name: input.name,
      kind: input.kind,
    });

    if (!updated) {
      return rejectedResult("id", "Catégorie introuvable : elle a peut-être été supprimée entre-temps.");
    }
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return rejectedResult("name", "Une catégorie du même nom et du même type existe déjà.");
    }

    return unexpectedResult("updateCategory", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/**
 * Merges one category into another of the same kind.
 *
 * Transactions and recurring series are repointed; budgets move where the target has no
 * budget for the same month, and the duplicates are deleted — the target's plan already
 * covers those periods, and the summary says how many were dropped, never silently. The
 * two kinds must match: merging an expense into an income category would move history to
 * the wrong side of every report.
 */
export async function mergeCategoriesAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  if (!canManageCategories(user.workspace.role)) {
    notFound();
  }

  const parsed = categoryMergeSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  if (input.sourceId === input.targetId) {
    return rejectedResult("targetId", "Choisissez une catégorie cible différente de la source.");
  }

  try {
    const [source, target] = await Promise.all([
      findCategory(user.workspace.id, input.sourceId),
      findCategory(user.workspace.id, input.targetId),
    ]);

    if (!source) {
      return rejectedResult("sourceId", "Catégorie source introuvable.");
    }
    if (!target) {
      return rejectedResult("targetId", "Catégorie cible introuvable.");
    }
    if (source.kind !== target.kind) {
      return rejectedResult(
        "targetId",
        "Les deux catégories doivent être du même type (recette ou dépense) : fusionner une dépense vers une recette déplacerait son histoire du mauvais côté.",
      );
    }

    const summary = await mergeCategories(user.workspace.id, source.id, target.id);
    if (!summary) {
      return rejectedResult("sourceId", "Catégorie source introuvable : elle a peut-être déjà été fusionnée entre-temps.");
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "category.merge",
      entityType: "CATEGORY",
      entityId: source.id,
      outcome: "SUCCESS",
      // Codes and references only: the affected rows may belong to other members.
      metadata: { targetId: input.targetId },
    });

    // No per-entity counters in the answer: the merge reaches rows another member keeps
    // private, and the issue forbids even disclosing their counts (M8-02).
    revalidatePath("/budget");
    return {
      status: "ok",
      message:
        summary.movedTransactions + summary.movedRecurring + summary.movedBudgets + summary.droppedBudgets === 0
          ? `« ${source.name} » fusionnée dans « ${target.name} » : rien d'autre à déplacer.`
          : `« ${source.name} » fusionnée dans « ${target.name} » : opérations, séries et budgets associés ont été déplacés.`,
    };
  } catch (error) {
    return unexpectedResult("mergeCategories", error);
  }
}

/**
 * Deletes one category. Deliberately not a merge: the screen shows the usage counts
 * first, because the schema rules are unforgiving — transactions lose their category
 * (their amounts stay), and the category's budgets are deleted with it.
 */
export async function deleteCategoryAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  if (!canManageCategories(user.workspace.role)) {
    notFound();
  }

  const parsed = recordIdInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const deleted = await deleteCategory(user.workspace.id, parsed.data.id);
    if (!deleted) {
      return rejectedResult("id", "Catégorie introuvable : elle a peut-être déjà été supprimée.");
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "category.delete",
      entityType: "CATEGORY",
      entityId: parsed.data.id,
      outcome: "SUCCESS",
    });
  } catch (error) {
    return unexpectedResult("deleteCategory", error);
  }

  revalidatePath("/budget");
  return { status: "ok" };
}

/**
 * Records an internal transfer as two linked movements, in one action.
 *
 * The amount is a positive magnitude and the direction comes from the two accounts; both
 * must carry the same currency — the app never converts, so a linked transfer exists
 * within one currency only. The two legs share a `transferGroupId` and are written in a
 * single database transaction: either both exist or neither does. An empty label gets the
 * default pair (« Virement vers … » / « Virement depuis … »), which reads well on both
 * account statements.
 */
export async function createTransferAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = transferInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;

  let transfer: { groupId: string; transactionIds: string[] };
  let currency: Currency;
  try {
    const [from, to] = await Promise.all([
      findAccount(viewerOf(user), input.fromAccountId),
      findAccount(viewerOf(user), input.toAccountId),
    ]);

    if (!from) {
      return rejectedResult("fromAccountId", "Compte source introuvable.");
    }
    if (!to) {
      return rejectedResult("toAccountId", "Compte de destination introuvable.");
    }

    if (from.currency !== to.currency) {
      return rejectedResult(
        "toAccountId",
        `Le compte source est en ${from.currency} et le compte de destination en ${to.currency} : un virement lié ne traverse pas les devises, aucune conversion n'est faite.`,
      );
    }

    const labels = input.label
      ? { source: input.label, destination: input.label }
      : defaultTransferLabels(from.name, to.name);

    currency = from.currency;
    transfer = await createTransferGroup({
      workspaceId: user.workspace.id,
      userId: user.id,
      scope: "PRIVATE",
      fromAccountId: from.id,
      toAccountId: to.id,
      currency,
      amount: input.amount,
      operationDate: input.operationDate,
      sourceLabel: labels.source,
      destinationLabel: labels.destination,
      notes: input.notes,
    });
  } catch (error) {
    return unexpectedResult("createTransfer", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "transaction.transfer",
    entityType: "TRANSFER",
    entityId: transfer.groupId,
    outcome: "SUCCESS",
    metadata: { currency, legs: transfer.transactionIds.length, scope: "PRIVATE" },
  });

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return {
    status: "ok",
    message:
      "Virement enregistré : les deux mouvements sont liés et se suppriment ensemble.",
  };
}

/**
 * Records a typed transfer between a company workspace and a personal or family
 * workspace (M10-06).
 *
 * Both accounts are looked up among the user's memberships and the account rows decide
 * their workspace — no workspace identifier comes from the browser. The actor must hold
 * the write permission in both workspaces with the budget module active on both (and
 * micro-business on the company side). The two legs are written in a single database
 * transaction with the typed record; deleting either leg removes both.
 */
export async function createWorkspaceTransferAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = workspaceTransferInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;
  const viewer = viewerOf(user);

  let transfer: { groupId: string; transactionIds: string[] };
  let flowLabel: string;
  let directionCode: string;
  let companyWorkspaceId: string;
  let personalWorkspaceId: string;

  try {
    const memberships = await listMemberships(user.id);
    const activeMembership =
      memberships.find((membership) => membership.id === viewer.workspaceId) ??
      user.workspace;

    async function locateAccount(accountId: string) {
      for (const membership of memberships) {
        const account = await findAccount(
          { workspaceId: membership.id, userId: user.id },
          accountId,
        );
        if (account) {
          return { account, membership };
        }
      }
      return null;
    }

    const companyLocated = await locateAccount(input.companyAccountId);
    if (!companyLocated) {
      return rejectedResult("companyAccountId", "Compte d'entreprise introuvable.");
    }
    const personalLocated = await locateAccount(input.personalAccountId);
    if (!personalLocated) {
      return rejectedResult(
        "personalAccountId",
        "Compte personnel ou familial introuvable.",
      );
    }

    if (companyLocated.membership.kind !== "COMPANY") {
      return rejectedResult(
        "companyAccountId",
        "Le compte choisi n'appartient pas à un espace entreprise.",
      );
    }
    if (
      personalLocated.membership.kind !== "PERSONAL" &&
      personalLocated.membership.kind !== "FAMILY"
    ) {
      return rejectedResult(
        "personalAccountId",
        "Le compte choisi n'appartient pas à un espace personnel ou familial.",
      );
    }

    if (
      activeMembership.id !== companyLocated.membership.id &&
      activeMembership.id !== personalLocated.membership.id
    ) {
      return rejectedResult(
        "companyAccountId",
        "Enregistrez le virement depuis l'un des deux espaces concernés.",
      );
    }

    const kindsError = workspaceTransferKindsError(
      companyLocated.membership.kind,
      personalLocated.membership.kind,
    );
    if (kindsError) {
      return rejectedResult("companyAccountId", kindsError);
    }

    for (const membership of [companyLocated.membership, personalLocated.membership]) {
      if (!hasPermission(membership.role, "write")) {
        return rejectedResult(
          "companyAccountId",
          `Vous n'avez pas le droit d'écriture dans l'espace « ${membership.name} ».`,
        );
      }
      if (!hasModule(membership, "budget")) {
        return rejectedResult(
          "companyAccountId",
          `Le module Budget n'est pas actif dans l'espace « ${membership.name} ».`,
        );
      }
    }
    if (!hasModule(companyLocated.membership, "micro-business")) {
      return rejectedResult(
        "companyAccountId",
        "Le module Micro-entreprise doit être actif dans l'espace entreprise.",
      );
    }

    if (companyLocated.account.currency !== personalLocated.account.currency) {
      return rejectedResult(
        "personalAccountId",
        `Le compte entreprise est en ${companyLocated.account.currency} et le compte personnel ou familial en ${personalLocated.account.currency} : un virement lié ne traverse pas les devises, aucune conversion n'est faite.`,
      );
    }

    const sourceSide = workspaceTransferSourceSide(input.flow, input.direction);
    const source = sourceSide === "COMPANY" ? companyLocated : personalLocated;
    const destination = sourceSide === "COMPANY" ? personalLocated : companyLocated;
    const direction = workspaceTransferDirection(input.flow, sourceSide);

    const labels = input.label
      ? { source: input.label, destination: input.label }
      : defaultTransferLabels(source.account.name, destination.account.name);

    transfer = await createWorkspaceTransfer({
      userId: user.id,
      flow: input.flow,
      fromWorkspaceId: source.membership.id,
      toWorkspaceId: destination.membership.id,
      fromAccountId: source.account.id,
      toAccountId: destination.account.id,
      currency: source.account.currency,
      amount: input.amount,
      operationDate: input.operationDate,
      sourceLabel: labels.source,
      destinationLabel: labels.destination,
      notes: input.notes,
    });

    flowLabel = WORKSPACE_TRANSFER_FLOW_LABELS[input.flow];
    directionCode =
      direction === "COMPANY_TO_PERSONAL" ? "company-to-personal" : "personal-to-company";
    companyWorkspaceId = companyLocated.membership.id;
    personalWorkspaceId = personalLocated.membership.id;
  } catch (error) {
    return unexpectedResult("createWorkspaceTransfer", error);
  }

  for (const workspaceId of [companyWorkspaceId, personalWorkspaceId]) {
    await recordAuditEventSafely({
      workspaceId,
      actorId: user.id,
      action: "transaction.workspace_transfer",
      entityType: "TRANSFER",
      entityId: transfer.groupId,
      outcome: "SUCCESS",
      metadata: {
        flow: input.flow,
        side: workspaceId === companyWorkspaceId ? "business" : "personal",
        direction: directionCode,
        scope: "PRIVATE",
      },
    });
  }

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return {
    status: "ok",
    message: `Virement « ${flowLabel} » enregistré : un mouvement dans chaque espace, liés et supprimables ensemble.`,
  };
}

/**
 * Ticks or unticks one transaction against a bank statement.
 *
 * The tick only writes its own date: correcting the line stays the entry form's job.
 * Each leg of a linked transfer is ticked from its own account's statement, so a leg is
 * tickable like any other row.
 */
export async function setTransactionReconciledAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = reconciliationInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let reconciledScope: "PRIVATE" | "SHARED" | "READ_ONLY" = "PRIVATE";

  try {
    const existing = await findTransaction(viewerOf(user), parsed.data.id);
    reconciledScope = existing?.scope ?? "PRIVATE";

    const updated = await setTransactionReconciled(viewerOf(user), {
      transactionId: parsed.data.id,
      reconciled: parsed.data.reconciled,
    });

    if (!updated) {
      return rejectedResult("id", "Opération introuvable : elle a peut-être été supprimée entre-temps.");
    }
  } catch (error) {
    return unexpectedResult("setTransactionReconciled", error);
  }

  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action: "transaction.reconcile",
    entityType: "TRANSACTION",
    entityId: parsed.data.id,
    outcome: "SUCCESS",
    metadata: { reconciled: parsed.data.reconciled, scope: reconciledScope },
  });

  revalidatePath("/budget");
  return { status: "ok" };
}

/**
 * Copies the previous month's budgets onto the month being displayed.
 *
 * Only genuinely missing envelopes are created: a row the owner already adjusted in the
 * target month stays untouched, and the summary says how many were left alone. An empty
 * source month is a plain answer, not an error.
 */
export async function copyBudgetsAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = budgetCopySchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const target = parsed.data.month;

  try {
    const previousKey = shiftMonthKey(budgetMonthKey(target.year, target.month), -1);
    const { year: previousYear, month: previousMonth } = parseMonthKey(previousKey);

    const { created, skipped, hasShared } = await copyBudgets(viewerOf(user), {
      from: { year: previousYear, month: previousMonth },
      to: target,
    });

    if (created > 0) {
      await recordAuditEventSafely({
        workspaceId: user.workspace.id,
        actorId: user.id,
        action: "budget.copy",
        entityType: "BUDGET",
        outcome: "SUCCESS",
        // Scope only: a count would mix private and shared copies in one number.
        metadata: { scope: hasShared ? "SHARED" : "PRIVATE" },
      });
    }

    revalidatePath("/budget");

    if (created === 0 && skipped === 0) {
      return {
        status: "ok",
        message: "Le mois précédent n'a aucun budget à copier. Créez-en d'abord un, il servira de modèle le mois prochain.",
      };
    }

    if (created === 0) {
      return {
        status: "ok",
        message: `Rien à copier : les ${skipped} budget${skipped > 1 ? "s" : ""} du mois précédent existent déjà ce mois-ci, dans leur version actuelle.`,
      };
    }

    return {
      status: "ok",
      message: `${created} budget${created > 1 ? "s" : ""} copié${created > 1 ? "s" : ""} depuis ${formatMonthLabel(previousYear, previousMonth)}${skipped > 0 ? ` — ${skipped} déjà présent${skipped > 1 ? "s" : ""}, laissé${skipped > 1 ? "s" : ""} tel${skipped > 1 ? "s" : ""} quel${skipped > 1 ? "s" : ""}` : ""}.`,
    };
  } catch (error) {
    return unexpectedResult("copyBudgets", error);
  }
}
