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
import {
  applyBudgetRecommendationDecision,
  dismissBudgetRecommendationDecision,
  findBudgetByPeriod,
} from "@/modules/budget/repository";
import { readBudgetRecommendations } from "@/modules/budget/recommendation-service";
import {
  RECOMMENDATION_FORMULA_VERSION,
  type BudgetRecommendation,
} from "@/modules/budget/recommendations";
import { viewerOf } from "@/modules/identity/scope";

/**
 * Server Actions for budget recommendations (M8-05).
 *
 * A recommendation is recomputed from the session's own read before anything is
 * written, so a forged or stale payload can never apply a different amount than the
 * one shown. Accepting and dismissing both persist the decision and the evidence it
 * was made on; only accepting touches an envelope.
 */

const decisionBaseSchema = z.object({
  categoryId: z.string().trim().min(1),
  currency: z.enum(SUPPORTED_CURRENCIES),
  month: z.string().refine(isValidMonthKey, "Mois invalide."),
});

const applySchema = decisionBaseSchema.extend({
  proposedAmount: z.string().trim().min(1),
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

export async function applyRecommendationAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("budget", "write-financial");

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
      categoryId: recommendation.categoryId,
      currency: recommendation.currency,
      targetYear: recommendation.targetYear,
      targetMonth: recommendation.targetMonth,
      formulaVersion: RECOMMENDATION_FORMULA_VERSION,
      proposedAmount: recommendation.proposedAmount,
      previousAmount: recommendation.currentBudget?.amount ?? null,
      evidence: recommendation.evidence,
      budgetId: recommendation.currentBudget?.id ?? null,
    });

    if (outcome === "already") {
      return rejectedResult(
        "categoryId",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    if (outcome === "budget_not_writable") {
      return rejectedResult(
        "categoryId",
        "Ce budget n'est plus modifiable : seul son créateur peut le changer.",
      );
    }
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
  const user = await requireModule("budget", "write-financial");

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
      categoryId: recommendation.categoryId,
      currency: recommendation.currency,
      targetYear: recommendation.targetYear,
      targetMonth: recommendation.targetMonth,
      formulaVersion: RECOMMENDATION_FORMULA_VERSION,
      proposedAmount: recommendation.proposedAmount,
      previousAmount: recommendation.currentBudget?.amount ?? null,
      evidence: recommendation.evidence,
    });

    if (outcome === "already") {
      return rejectedResult(
        "categoryId",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }
  } catch (error) {
    return unexpectedResult("dismissRecommendation", error);
  }

  revalidatePath("/budget");
  return {
    status: "ok",
    message: "Recommandation ignorée ; la décision est enregistrée.",
  };
}
