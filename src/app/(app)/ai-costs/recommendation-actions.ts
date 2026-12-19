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
import { refreshAlerts } from "@/modules/alerts/refresh";
import { AI_BUDGET_DIMENSIONS, type AiBudgetDimension } from "@/modules/ai-costs/budgets";
import {
  AI_RECOMMENDATION_KIND,
  type AiSpendRecommendation,
} from "@/modules/ai-costs/recommendations";
import { readAiSpendRecommendations } from "@/modules/ai-costs/recommendation-service";
import {
  applyAiSpendRecommendationDecision,
  dismissAiSpendRecommendationDecision,
  snoozeAiSpendRecommendationDecision,
  undoAiSpendRecommendationDecision,
} from "@/modules/ai-costs/repository";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { viewerOf } from "@/modules/identity/scope";
import {
  SNOOZE_DURATION_DAYS,
  snoozeDeadline,
} from "@/modules/recommendations/domain";

/**
 * Server Actions for AI spend threshold recommendations (M17-02).
 *
 * The recommendation is recomputed from the session's own read before anything is
 * written; a stale or forged payload is refused. Every decision requires the
 * `ai-costs` write permission and is audited with codes only. Accepting or undoing a
 * cap re-evaluates alerts, like the manual AI budget form.
 */

const DIMENSION_CODES = AI_BUDGET_DIMENSIONS.map(({ code }) => code) as [
  AiBudgetDimension,
  ...AiBudgetDimension[],
];

const decisionBaseSchema = z.object({
  dimension: z.enum(DIMENSION_CODES),
  dimensionValue: z.string().trim().max(128),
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
  dimension: AiBudgetDimension,
  dimensionValue: string,
  currency: AiSpendRecommendation["scope"]["currency"],
): Promise<
  | { ok: true; recommendation: AiSpendRecommendation }
  | { ok: false; result: ActionResult }
> {
  const read = await readAiSpendRecommendations(viewerOf(user), monthKey);
  if (read.truncated || read.set === null) {
    return {
      ok: false,
      result: rejectedResult(
        "month",
        "L'historique des coûts IA dépasse la limite de lecture : réessayez plus tard.",
      ),
    };
  }

  const recommendation = read.set.recommendations.find(
    (entry) =>
      entry.scope.dimension === dimension &&
      entry.scope.dimensionValue === dimensionValue &&
      entry.scope.currency === currency,
  );
  if (!recommendation) {
    return {
      ok: false,
      result: rejectedResult(
        "dimension",
        "Cette recommandation IA n'est plus disponible : rechargez la page.",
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

async function refreshAfterBudgetChange(
  user: Awaited<ReturnType<typeof requireModule>>,
): Promise<void> {
  await refreshAlerts(viewerOf(user)).catch((error) =>
    unexpectedResult("refreshAlerts", error),
  );
}

export async function applyAiRecommendationAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("ai-costs", "write");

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
      parsed.data.dimension,
      parsed.data.dimensionValue,
      parsed.data.currency,
    );
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    if (!recommendation.proposedAmount.equals(proposed)) {
      return rejectedResult(
        "proposedAmount",
        "La recommandation IA a changé depuis l'affichage : rechargez la page avant d'accepter.",
      );
    }

    const outcome = await applyAiSpendRecommendationDecision(viewerOf(user), {
      recommendation,
    });
    if (outcome.status === "already") {
      return rejectedResult(
        "dimension",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }
    if (outcome.status === "budget_not_writable") {
      return rejectedResult(
        "dimension",
        "Ce plafond IA n'est plus modifiable : rechargez la page.",
      );
    }

    await auditDecision(
      user,
      "recommendation.accept",
      outcome.recommendationId,
      "SUCCESS",
      {
        kind: recommendation.kind,
        confidence: recommendation.confidence,
        status: "ACCEPTED",
      },
    );
  } catch (error) {
    return unexpectedResult("applyAiRecommendation", error);
  }

  await refreshAfterBudgetChange(user);
  revalidatePath("/ai-costs");
  revalidatePath("/alerts");
  revalidatePath("/dashboard");
  return {
    status: "ok",
    message: "Plafond IA ajusté exactement au montant proposé ; la décision est enregistrée.",
  };
}

export async function dismissAiRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireModule("ai-costs", "write");

  const parsed = decisionBaseSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const resolved = await resolveProposal(
      user,
      parsed.data.month,
      parsed.data.dimension,
      parsed.data.dimensionValue,
      parsed.data.currency,
    );
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    const outcome = await dismissAiSpendRecommendationDecision(viewerOf(user), {
      recommendation,
    });
    if (outcome.status === "already") {
      return rejectedResult(
        "dimension",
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
    return unexpectedResult("dismissAiRecommendation", error);
  }

  revalidatePath("/ai-costs");
  return {
    status: "ok",
    message: "Recommandation ignorée ; la décision est enregistrée.",
  };
}

export async function snoozeAiRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireModule("ai-costs", "write");

  const parsed = snoozeSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const resolved = await resolveProposal(
      user,
      parsed.data.month,
      parsed.data.dimension,
      parsed.data.dimensionValue,
      parsed.data.currency,
    );
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    const outcome = await snoozeAiSpendRecommendationDecision(viewerOf(user), {
      recommendation,
      snoozedUntil: snoozeDeadline(new Date(), parsed.data.days),
    });
    if (outcome.status === "already") {
      return rejectedResult(
        "dimension",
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
    return unexpectedResult("snoozeAiRecommendation", error);
  }

  revalidatePath("/ai-costs");
  return {
    status: "ok",
    message: `Recommandation reportée de ${parsed.data.days} jours ; elle réapparaîtra après cette échéance.`,
  };
}

export async function undoAiRecommendationAction(values: unknown): Promise<ActionResult> {
  const user = await requireModule("ai-costs", "write");

  const parsed = undoRecommendationSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const outcome = await undoAiSpendRecommendationDecision(
      viewerOf(user),
      parsed.data.id,
    );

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
      await auditDecision(user, "recommendation.undo", parsed.data.id, "REFUSED", {
        kind: AI_RECOMMENDATION_KIND,
        result: "CHANGED",
      });
      return rejectedResult(
        "id",
        "Le plafond IA a changé depuis l'acceptation : annulation refusée pour ne pas écraser vos modifications.",
      );
    }

    await auditDecision(user, "recommendation.undo", parsed.data.id, "SUCCESS", {
      kind: AI_RECOMMENDATION_KIND,
      status: "UNDONE",
    });
  } catch (error) {
    return unexpectedResult("undoAiRecommendation", error);
  }

  await refreshAfterBudgetChange(user);
  revalidatePath("/ai-costs");
  revalidatePath("/alerts");
  revalidatePath("/dashboard");
  return {
    status: "ok",
    message: "Acceptation annulée : l'état précédent du plafond IA est restauré.",
  };
}
