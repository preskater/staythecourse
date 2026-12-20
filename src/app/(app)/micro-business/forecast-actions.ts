"use server";

import { revalidatePath } from "next/cache";
import {
  invalidResult,
  rejectedResult,
  unexpectedResult,
  type ActionResult,
} from "@/lib/actions";
import { toDateOnlyString } from "@/lib/dates";
import { recordIdInput } from "@/lib/validation";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import { forecastRecordInputSchema } from "@/modules/profitability/forecast";
import {
  createProjectEstimate,
  createProjectForecastOverride,
  revokeProjectForecastOverride,
} from "@/modules/profitability/forecast.repository";
import { canReadProfitability } from "@/modules/profitability/service";
import { requireBusinessManager } from "./manager-guard";

/**
 * Write Server Actions for the forecast at completion (M15-02).
 *
 * The business-manager guard checks the session, the `micro-business` module and the
 * role; the confidential `read-internal-rates` permission is checked before parsing or
 * querying anything, because the forecast exposes internal costs. Every identifier
 * from the browser is re-checked inside the workspace by the repository. Estimates and
 * overrides are append-only and audited; the rationale and the amount never reach the
 * audit trail.
 */

const FORECAST_DENIED =
  "Le coût final et les taux internes sont confidentiels : seul le propriétaire de l'espace peut les consulter et les enregistrer.";
const PROJECT_NOT_FOUND = "Projet introuvable : il a peut-être été supprimé.";

function refreshForecastPages(): void {
  revalidatePath("/micro-business/forecast");
  revalidatePath("/micro-business");
}

export async function saveProjectEstimateAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  if (!canReadProfitability(guard.user)) {
    return { status: "error", message: FORECAST_DENIED };
  }

  const parsed = forecastRecordInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;
  let saved;
  try {
    saved = await createProjectEstimate({
      workspaceId: guard.user.workspace.id,
      projectId: input.projectId,
      currency: input.currency,
      amount: input.amount,
      rationale: input.rationale,
      recordedOn: input.recordedOn,
      createdBy: guard.user.id,
    });
  } catch (error) {
    return unexpectedResult("saveProjectEstimate", error);
  }

  if (!saved) {
    return rejectedResult("projectId", PROJECT_NOT_FOUND);
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "project_estimate.record",
    entityType: "PROJECT_ESTIMATE",
    entityId: saved.id,
    outcome: "SUCCESS",
    metadata: {
      projectId: input.projectId,
      currency: input.currency,
      recordedOn: toDateOnlyString(input.recordedOn),
    },
  });

  refreshForecastPages();
  return { status: "ok", message: "Estimé de reste à faire enregistré." };
}

export async function saveProjectForecastOverrideAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  if (!canReadProfitability(guard.user)) {
    return { status: "error", message: FORECAST_DENIED };
  }

  const parsed = forecastRecordInputSchema.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const input = parsed.data;
  let saved;
  try {
    saved = await createProjectForecastOverride({
      workspaceId: guard.user.workspace.id,
      projectId: input.projectId,
      currency: input.currency,
      amount: input.amount,
      rationale: input.rationale,
      recordedOn: input.recordedOn,
      createdBy: guard.user.id,
    });
  } catch (error) {
    return unexpectedResult("saveProjectForecastOverride", error);
  }

  if (!saved) {
    return rejectedResult("projectId", PROJECT_NOT_FOUND);
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "project_forecast.override",
    entityType: "PROJECT_FORECAST_OVERRIDE",
    entityId: saved.id,
    outcome: "SUCCESS",
    metadata: {
      projectId: input.projectId,
      currency: input.currency,
      recordedOn: toDateOnlyString(input.recordedOn),
    },
  });

  refreshForecastPages();
  return { status: "ok", message: "Surcharge du coût final enregistrée." };
}

export async function revokeProjectForecastOverrideAction(values: unknown): Promise<ActionResult> {
  const guard = await requireBusinessManager();
  if ("refusal" in guard) {
    return guard.refusal;
  }

  if (!canReadProfitability(guard.user)) {
    return { status: "error", message: FORECAST_DENIED };
  }

  const parsed = recordIdInput.safeParse(values);
  if (!parsed.success) {
    return invalidResult(parsed.error);
  }

  const revokedAt = new Date();
  let revoked;
  try {
    revoked = await revokeProjectForecastOverride({
      workspaceId: guard.user.workspace.id,
      id: parsed.data.id,
      revokedBy: guard.user.id,
      revokedAt,
    });
  } catch (error) {
    return unexpectedResult("revokeProjectForecastOverride", error);
  }

  if (!revoked) {
    return rejectedResult("id", "Surcharge introuvable ou déjà retirée.");
  }

  await recordAuditEventSafely({
    workspaceId: guard.user.workspace.id,
    actorId: guard.user.id,
    action: "project_forecast.override_revoke",
    entityType: "PROJECT_FORECAST_OVERRIDE",
    entityId: parsed.data.id,
    outcome: "SUCCESS",
    metadata: { revokedOn: toDateOnlyString(revokedAt) },
  });

  refreshForecastPages();
  return { status: "ok", message: "Surcharge retirée : le total calculé reprend effet." };
}
