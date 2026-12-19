"use server";

import Decimal from "decimal.js";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  invalidResult,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { requireModule } from "@/lib/auth/guard";
import { isValidMonthKey } from "@/lib/dates";
import { parseAmountInput, SUPPORTED_CURRENCIES } from "@/lib/money";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  applyBudgetRecommendationDecision,
  dismissBudgetRecommendationDecision,
  findBudgetByPeriod,
  snoozeBudgetRecommendationDecision,
  undoBudgetRecommendationDecision,
} from "@/modules/budget/repository";
import { readBudgetRecommendations } from "@/modules/budget/recommendation-service";
import {
  BUDGET_RECOMMENDATION_KIND,
  type BudgetRecommendation,
} from "@/modules/budget/recommendations";
import { viewerOf } from "@/modules/identity/scope";
import {
  SNOOZE_DURATION_DAYS,
  snoozeDeadline,
} from "@/modules/recommendations/domain";

/**
 * Server Actions for budget recommendations (M8-05 / M17-01).
 *
 * A recommendation is recomputed from the session's own read before anything is
 * written, so a forged or stale payload can never apply a different amount than the
 * one shown. Accepting, dismissing and snoozing persist the decision and the evidence
 * it was made on; only accepting touches an envelope, and only undo changes it back,
 * strictly. Every decision is audited with codes only — never an amount or a category
 * name.
 */

const decisionBaseSchema = z.object({
  categoryId: z.string().trim().min(1),
  currency: z.enum(SUPPORTED_CURRENCIES),
  month: z.string().refine(isValidMonthKey, "Mois invalide."),
});

const applySchema = decisionBaseSchema.extend({
  proposedAmount: z.string().trim().min(1),
});

const snoozeSchema = decisionBaseSchema.extend({
  days: z.union([
    z.literal(SNOOZE_DURATION_DAYS[0]),
    z.literal(SNOOZE_DURATION_DAYS[1]),
  ]),
});

const undoRecommendationSchema = z.object({
  id: z.string().trim().min(1),
});

async function resolveProposal(
  user: Awaited<ReturnType<typeof requireModule>>,
  monthKey: string,
  categoryId: string,
  currency: BudgetRecommendation["currency"],
): Promise<
  | { ok: true; recommendation: BudgetRecommendation }
  | { ok: false; result: ActionResult }
> {
  const read = await readBudgetRecommendations(viewerOf(user), monthKey);
  if (read.truncated || read.set === null) {
    return {
      ok: false,
      result: rejectedResult(
        "month",
        "L'historique partagé dépasse la limite de lecture : réessayez plus tard.",
      ),
    };
  }

  const recommendation = read.set.recommendations.find(
    (entry) => entry.categoryId === categoryId && entry.currency === currency,
  );
  if (!recommendation) {
    return {
      ok: false,
      result: rejectedResult(
        "categoryId",
        "Cette recommandation n'est plus disponible : rechargez la page.",
      ),
    };
  }

  return { ok: true, recommendation };
}

async function auditDecision(
  user: Awaited<ReturnType<typeof requireModule>>,
  action:
    | "recommendation.accept"
    | "recommendation.dismiss"
    | "recommendation.snooze"
    | "recommendation.undo",
  recommendationId: string,
  outcome: "SUCCESS" | "REFUSED",
  metadata: Record<string, string | number>,
): Promise<void> {
  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action,
    entityType: "RECOMMENDATION",
    entityId: recommendationId,
    outcome,
    metadata,
  });
}

export async function applyRecommendationAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = applySchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let proposed: Decimal;
  try {
    proposed = parseAmountInput(parsed.data.proposedAmount);
  } catch {
    return rejectedResult("proposedAmount", "Montant invalide.");
  }

  try {
    const resolved = await resolveProposal(
      user,
      parsed.data.month,
      parsed.data.categoryId,
      parsed.data.currency,
    );
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    if (!recommendation.proposedAmount.equals(proposed)) {
      return rejectedResult(
        "proposedAmount",
        "La recommandation a changé depuis l'affichage : rechargez la page avant d'accepter.",
      );
    }

    // Creating a shared envelope collides with the member's own budget for the period
    // (the unique key is per creator): name the way out instead of a database error.
    if (recommendation.currentBudget === null) {
      const existing = await findBudgetByPeriod(viewerOf(user), {
        categoryId: recommendation.categoryId,
        year: recommendation.targetYear,
        month: recommendation.targetMonth,
        currency: recommendation.currency,
      });
      // Another member's READ_ONLY budget is visible here but does not collide with the
      // creator-keyed unique index: only the member's own row blocks the creation.
      if (existing?.canChangeScope) {
        return rejectedResult(
          "categoryId",
          "Vous avez déjà un budget pour ce mois et cette devise : ajustez-le dans l'onglet Budgets, ou partagez-le.",
        );
      }
    }

    const outcome = await applyBudgetRecommendationDecision(viewerOf(user), {
      recommendation,
    });

    if (outcome.status === "already") {
      return rejectedResult(
        "categoryId",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    if (outcome.status === "budget_not_writable") {
      return rejectedResult(
        "categoryId",
        "Ce budget n'est plus modifiable : seul son créateur peut le changer.",
      );
    }

    await auditDecision(user, "recommendation.accept", outcome.recommendationId, "SUCCESS", {
      kind: recommendation.kind,
      confidence: recommendation.confidence,
      status: "ACCEPTED",
    });
  } catch (error) {
    return unexpectedResult("applyRecommendation", error);
  }

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return {
    status: "ok",
    message: "Budget ajusté exactement au montant proposé ; la décision est enregistrée.",
  };
}

export async function dismissRecommendationAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = decisionBaseSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const resolved = await resolveProposal(
      user,
      parsed.data.month,
      parsed.data.categoryId,
      parsed.data.currency,
    );
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    const outcome = await dismissBudgetRecommendationDecision(viewerOf(user), {
      recommendation,
    });

    if (outcome.status === "already") {
      return rejectedResult(
        "categoryId",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    await auditDecision(
      user,
      "recommendation.dismiss",
      outcome.recommendationId,
      "SUCCESS",
      {
        kind: recommendation.kind,
        confidence: recommendation.confidence,
        status: "DISMISSED",
      },
    );
  } catch (error) {
    return unexpectedResult("dismissRecommendation", error);
  }

  revalidatePath("/budget");
  return {
    status: "ok",
    message: "Recommandation ignorée ; la décision est enregistrée.",
  };
}

export async function snoozeRecommendationAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = snoozeSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const resolved = await resolveProposal(
      user,
      parsed.data.month,
      parsed.data.categoryId,
      parsed.data.currency,
    );
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    const outcome = await snoozeBudgetRecommendationDecision(viewerOf(user), {
      recommendation,
      snoozedUntil: snoozeDeadline(new Date(), parsed.data.days),
    });

    if (outcome.status === "already") {
      return rejectedResult(
        "categoryId",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    await auditDecision(
      user,
      "recommendation.snooze",
      outcome.recommendationId,
      "SUCCESS",
      {
        kind: recommendation.kind,
        confidence: recommendation.confidence,
        status: "SNOOZED",
        days: parsed.data.days,
      },
    );
  } catch (error) {
    return unexpectedResult("snoozeRecommendation", error);
  }

  revalidatePath("/budget");
  return {
    status: "ok",
    message: `Recommandation reportée de ${parsed.data.days} jours ; elle réapparaîtra après cette échéance.`,
  };
}

export async function undoRecommendationAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write");

  const parsed = undoRecommendationSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const outcome = await undoBudgetRecommendationDecision(viewerOf(user), parsed.data.id);

    if (outcome.status === "not_found") {
      return rejectedResult(
        "id",
        "Cette recommandation est introuvable : rechargez la page.",
      );
    }

    if (outcome.status === "not_accepted") {
      return rejectedResult(
        "id",
        "Seule une recommandation acceptée peut être annulée : rechargez la page.",
      );
    }

    if (outcome.status === "changed") {
      await auditDecision(
        user,
        "recommendation.undo",
        parsed.data.id,
        "REFUSED",
        { kind: BUDGET_RECOMMENDATION_KIND, result: "CHANGED" },
      );
      return rejectedResult(
        "id",
        "Le budget a changé depuis l'acceptation : annulation refusée pour ne pas écraser vos modifications.",
      );
    }

    await auditDecision(user, "recommendation.undo", parsed.data.id, "SUCCESS", {
      kind: BUDGET_RECOMMENDATION_KIND,
      status: "UNDONE",
    });
  } catch (error) {
    return unexpectedResult("undoRecommendation", error);
  }

  revalidatePath("/budget");
  revalidatePath("/dashboard");
  return {
    status: "ok",
    message: "Acceptation annulée : l'état précédent du budget est restauré.",
  };
}
