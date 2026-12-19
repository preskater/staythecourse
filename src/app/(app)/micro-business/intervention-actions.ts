"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  invalidResult,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { requireModule, type SessionUser } from "@/lib/auth/guard";
import { canManageBusinessRecords } from "@/modules/identity/workspace";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import {
  buildInterventionDraft,
  COMMERCIAL_INTERVENTION_KIND,
  type InterventionRecommendation,
} from "@/modules/micro-business/interventions";
import { readCommercialInterventions } from "@/modules/micro-business/intervention-service";
import {
  applyCommercialInterventionDecision,
  dismissCommercialInterventionDecision,
  snoozeCommercialInterventionDecision,
  undoCommercialInterventionDecision,
} from "@/modules/micro-business/interventions.repository";
import { canReadInternalRates } from "@/modules/micro-business/rates";
import {
  SNOOZE_DURATION_DAYS,
  snoozeDeadline,
} from "@/modules/recommendations/domain";

/**
 * Server Actions for commercial intervention suggestions (M17-05).
 *
 * Viewing margin evidence and creating client-facing drafts require both the
 * micro-business manager role (owner/admin) and `read-internal-rates`; every action
 * recomputes the suggestion from the session and refuses a stale displayed value.
 * Accepting creates a draft only — nothing is ever sent to a client or provider — and
 * every decision/draft write is audited with codes only (no amount, name or text).
 */

const ACCESS_MESSAGE =
  "Les interventions commerciales demandent la permission « taux internes » et un rôle de gestionnaire (propriétaire ou administrateur).";

type InterventionActor =
  | { user: SessionUser }
  | { refusal: ActionResult };

async function requireInterventionActor(): Promise<InterventionActor> {
  const user = await requireModule("micro-business", "write");
  if (
    !canManageBusinessRecords(user.workspace.role) ||
    !canReadInternalRates(user.workspace.role)
  ) {
    return { refusal: { status: "error", message: ACCESS_MESSAGE } };
  }
  return { user };
}

const decisionBaseSchema = z.object({
  subjectKey: z.string().trim().min(1).max(500),
});

const applySchema = decisionBaseSchema.extend({
  observedValue: z.string().trim().min(1).max(64),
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
  user: SessionUser,
  subjectKey: string,
): Promise<
  | { ok: true; recommendation: InterventionRecommendation }
  | { ok: false; result: ActionResult }
> {
  const read = await readCommercialInterventions(user, new Date());
  const recommendation = read.recommendations.find(
    (entry) => entry.subjectKey === subjectKey,
  );
  if (!recommendation) {
    return {
      ok: false,
      result: rejectedResult(
        "subjectKey",
        "Cette recommandation commerciale n'est plus disponible : rechargez la page.",
      ),
    };
  }
  return { ok: true, recommendation };
}

export async function applyInterventionRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const actor = await requireInterventionActor();
  if ("refusal" in actor) return actor.refusal;
  const user = actor.user;

  const parsed = applySchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  try {
    const resolved = await resolveProposal(user, parsed.data.subjectKey);
    if (!resolved.ok) return resolved.result;
    const recommendation = resolved.recommendation;

    if (recommendation.proposedAction.observedValue !== parsed.data.observedValue) {
      return rejectedResult(
        "subjectKey",
        "La recommandation commerciale a changé depuis l'affichage : rechargez la page avant d'accepter.",
      );
    }

    const draft = buildInterventionDraft(recommendation);
    const outcome = await applyCommercialInterventionDecision(
      { workspaceId: user.workspace.id, userId: user.id },
      { recommendation, draft },
    );
    if (outcome.status === "already") {
      return rejectedResult(
        "subjectKey",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "recommendation.accept",
      entityType: "RECOMMENDATION",
      entityId: outcome.recommendationId,
      outcome: "SUCCESS",
      metadata: {
        kind: recommendation.kind,
        confidence: recommendation.confidence,
        status: "ACCEPTED",
      },
    });
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "intervention_draft.create",
      entityType: "INTERVENTION_DRAFT",
      entityId: outcome.draftId,
      outcome: "SUCCESS",
      metadata: { kind: draft.kind },
    });
  } catch (error) {
    return unexpectedResult("applyInterventionRecommendation", error);
  }

  revalidatePath("/micro-business/interventions");
  revalidatePath("/micro-business");
  return {
    status: "ok",
    message: "Décision enregistrée : un brouillon a été créé ; rien n'a été envoyé.",
  };
}

export async function dismissInterventionRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const actor = await requireInterventionActor();
  if ("refusal" in actor) return actor.refusal;
  const user = actor.user;

  const parsed = decisionBaseSchema.safeParse(values);
  if (!parsed.success) return invalidResult(parsed.error);

  try {
    const resolved = await resolveProposal(user, parsed.data.subjectKey);
    if (!resolved.ok) return resolved.result;
    const recommendation = resolved.recommendation;

    const outcome = await dismissCommercialInterventionDecision(
      { workspaceId: user.workspace.id, userId: user.id },
      { recommendation },
    );
    if (outcome.status === "already") {
      return rejectedResult(
        "subjectKey",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "recommendation.dismiss",
      entityType: "RECOMMENDATION",
      entityId: outcome.recommendationId,
      outcome: "SUCCESS",
      metadata: {
        kind: recommendation.kind,
        confidence: recommendation.confidence,
        status: "DISMISSED",
      },
    });
  } catch (error) {
    return unexpectedResult("dismissInterventionRecommendation", error);
  }

  revalidatePath("/micro-business/interventions");
  return {
    status: "ok",
    message: "Recommandation ignorée ; la décision est enregistrée.",
  };
}

export async function snoozeInterventionRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const actor = await requireInterventionActor();
  if ("refusal" in actor) return actor.refusal;
  const user = actor.user;

  const parsed = snoozeSchema.safeParse(values);
  if (!parsed.success) return invalidResult(parsed.error);

  try {
    const resolved = await resolveProposal(user, parsed.data.subjectKey);
    if (!resolved.ok) return resolved.result;
    const recommendation = resolved.recommendation;

    const outcome = await snoozeCommercialInterventionDecision(
      { workspaceId: user.workspace.id, userId: user.id },
      {
        recommendation,
        snoozedUntil: snoozeDeadline(new Date(), parsed.data.days),
      },
    );
    if (outcome.status === "already") {
      return rejectedResult(
        "subjectKey",
        "Cette recommandation a déjà été décidée : rechargez la page.",
      );
    }
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "recommendation.snooze",
      entityType: "RECOMMENDATION",
      entityId: outcome.recommendationId,
      outcome: "SUCCESS",
      metadata: {
        kind: recommendation.kind,
        confidence: recommendation.confidence,
        status: "SNOOZED",
        days: parsed.data.days,
      },
    });
  } catch (error) {
    return unexpectedResult("snoozeInterventionRecommendation", error);
  }

  revalidatePath("/micro-business/interventions");
  return {
    status: "ok",
    message: `Recommandation reportée de ${parsed.data.days} jours ; elle réapparaîtra après cette échéance.`,
  };
}

export async function undoInterventionRecommendationAction(
  values: unknown,
): Promise<ActionResult> {
  const actor = await requireInterventionActor();
  if ("refusal" in actor) return actor.refusal;
  const user = actor.user;

  const parsed = undoRecommendationSchema.safeParse(values);
  if (!parsed.success) return invalidResult(parsed.error);

  try {
    const outcome = await undoCommercialInterventionDecision(
      { workspaceId: user.workspace.id, userId: user.id },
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
      await recordAuditEventSafely({
        workspaceId: user.workspace.id,
        actorId: user.id,
        action: "recommendation.undo",
        entityType: "RECOMMENDATION",
        entityId: parsed.data.id,
        outcome: "REFUSED",
        metadata: { kind: COMMERCIAL_INTERVENTION_KIND, result: "CHANGED" },
      });
      return rejectedResult(
        "id",
        "Le brouillon lié a changé ou disparu depuis l'acceptation : annulation refusée.",
      );
    }

    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "recommendation.undo",
      entityType: "RECOMMENDATION",
      entityId: parsed.data.id,
      outcome: "SUCCESS",
      metadata: { kind: COMMERCIAL_INTERVENTION_KIND, status: "UNDONE" },
    });
    await recordAuditEventSafely({
      workspaceId: user.workspace.id,
      actorId: user.id,
      action: "intervention_draft.delete",
      entityType: "INTERVENTION_DRAFT",
      entityId: outcome.deletedDraftId,
      outcome: "SUCCESS",
    });
  } catch (error) {
    return unexpectedResult("undoInterventionRecommendation", error);
  }

  revalidatePath("/micro-business/interventions");
  revalidatePath("/micro-business");
  return {
    status: "ok",
    message:
      "Acceptation annulée : le brouillon a été supprimé et la recommandation est de nouveau ouverte.",
  };
}
