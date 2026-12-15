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
import { parseAmountInput } from "@/lib/money";
import {
  applyModelRoutingRecommendationDecision,
  dismissModelRoutingRecommendationDecision,
  snoozeModelRoutingRecommendationDecision,
  undoModelRoutingRecommendationDecision,
} from "@/modules/agents/repository";
import {
  MODEL_ROUTING_KIND,
  type ModelRoutingRecommendation,
} from "@/modules/agents/routing";
import { readModelRoutingRecommendations } from "@/modules/agents/routing-service";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { viewerOf } from "@/modules/identity/scope";
import {
  SNOOZE_DURATION_DAYS,
  snoozeDeadline,
} from "@/modules/recommendations/domain";

/**
 * Server Actions for model-routing recommendations (M17-03).
 *
 * Accepting records the decision only: no agent configuration is changed. The
 * proposal is recomputed from the session's own read before anything is written and a
 * stale or forged cost comparison is refused. Every decision requires the `agents`
 * write permission and is audited with codes only — never a model name or an amount.
 */

const decisionBaseSchema = z.object({
  subjectKey: z.string().trim().min(1).max(500),
});

const applySchema = decisionBaseSchema.extend({
  fromCostPerSuccess: z.string().trim().min(1),
  toCostPerSuccess: z.string().trim().min(1),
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
  subjectKey: string,
): Promise<
  | { ok: true; recommendation: ModelRoutingRecommendation }
  | { ok: false; result: ActionResult }
> {
  const read = await readModelRoutingRecommendations(viewerOf(user), new Date());
  if (read.truncated || read.set === null) {
    return {
      ok: false,
      result: rejectedResult(
        "subjectKey",
        "L'historique des runs dépasse la limite de lecture : réessayez plus tard.",
      ),
    };
  }

  const recommendation = read.set.recommendations.find(
    (entry) => entry.subjectKey === subjectKey,
  );
  if (!recommendation) {
    return {
      ok: false,
      result: rejectedResult(
        "subjectKey",
        "Cette recommandation de routage n'est plus disponible : rechargez la page.",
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
  metadata: Record<string, string | number>,
): Promise<void> {
  await recordAuditEventSafely({
    workspaceId: user.workspace.id,
    actorId: user.id,
    action,
    entityType: "RECOMMENDATION",
    entityId: recommendationId,
    outcome: "SUCCESS",
    metadata,
  });
}

export async function applyModelRoutingRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireModule("agents", "write");

  const parsed = applySchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  let fromCost: Decimal;
  let toCost: Decimal;
  try {
    fromCost = parseAmountInput(parsed.data.fromCostPerSuccess);
    toCost = parseAmountInput(parsed.data.toCostPerSuccess);
  } catch {
    return rejectedResult("subjectKey", "Coûts invalides.");
  }

  try {
    const resolved = await resolveProposal(user, parsed.data.subjectKey);
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;
    if (
      !new Decimal(recommendation.proposedAction.fromCostPerSuccess).equals(fromCost) ||
      !new Decimal(recommendation.proposedAction.toCostPerSuccess).equals(toCost)
    ) {
      return rejectedResult(
        "subjectKey",
        "La recommandation de routage a changé depuis l'affichage : rechargez la page avant d'accepter.",
      );
    }

    const outcome = await applyModelRoutingRecommendationDecision(viewerOf(user), {
      recommendation,
    });
    if (outcome.status === "already") {
      return rejectedResult(
        "subjectKey",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    await auditDecision(user, "recommendation.accept", outcome.recommendationId, {
      kind: recommendation.kind,
      confidence: recommendation.confidence,
      status: "ACCEPTED",
    });
  } catch (error) {
    return unexpectedResult("applyModelRoutingRecommendation", error);
  }

  revalidatePath("/agents");
  return {
    status: "ok",
    message:
      "Décision enregistrée ; aucune configuration d'agent n'a été modifiée.",
  };
}

export async function dismissModelRoutingRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireModule("agents", "write");

  const parsed = decisionBaseSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const resolved = await resolveProposal(user, parsed.data.subjectKey);
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    const outcome = await dismissModelRoutingRecommendationDecision(viewerOf(user), {
      recommendation,
    });
    if (outcome.status === "already") {
      return rejectedResult(
        "subjectKey",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    await auditDecision(user, "recommendation.dismiss", outcome.recommendationId, {
      kind: recommendation.kind,
      confidence: recommendation.confidence,
      status: "DISMISSED",
    });
  } catch (error) {
    return unexpectedResult("dismissModelRoutingRecommendation", error);
  }

  revalidatePath("/agents");
  return {
    status: "ok",
    message: "Recommandation ignorée ; la décision est enregistrée.",
  };
}

export async function snoozeModelRoutingRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireModule("agents", "write");

  const parsed = snoozeSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const resolved = await resolveProposal(user, parsed.data.subjectKey);
    if (!resolved.ok) {
      return resolved.result;
    }
    const recommendation = resolved.recommendation;

    const outcome = await snoozeModelRoutingRecommendationDecision(viewerOf(user), {
      recommendation,
      snoozedUntil: snoozeDeadline(new Date(), parsed.data.days),
    });
    if (outcome.status === "already") {
      return rejectedResult(
        "subjectKey",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    await auditDecision(user, "recommendation.snooze", outcome.recommendationId, {
      kind: recommendation.kind,
      confidence: recommendation.confidence,
      status: "SNOOZED",
      days: parsed.data.days,
    });
  } catch (error) {
    return unexpectedResult("snoozeModelRoutingRecommendation", error);
  }

  revalidatePath("/agents");
  return {
    status: "ok",
    message: `Recommandation reportée de ${parsed.data.days} jours ; elle réapparaîtra après cette échéance.`,
  };
}

export async function undoModelRoutingRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const user = await requireModule("agents", "write");

  const parsed = undoRecommendationSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const outcome = await undoModelRoutingRecommendationDecision(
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

    await auditDecision(user, "recommendation.undo", parsed.data.id, {
      kind: MODEL_ROUTING_KIND,
      status: "UNDONE",
    });
  } catch (error) {
    return unexpectedResult("undoModelRoutingRecommendation", error);
  }

  revalidatePath("/agents");
  return {
    status: "ok",
    message: "Acceptation annulée : la recommandation de routage est de nouveau ouverte.",
  };
}
