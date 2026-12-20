import { z } from "zod";
import { amount, optionalText, requiredDate } from "@/lib/validation";
import type { WorkspaceKind } from "@/modules/identity/workspace";

/**
 * Typed transfers between a company workspace and a personal or family workspace
 * (M10-06).
 *
 * Only explicit flows cross the boundary: compensation, contribution, reimbursement
 * and withdrawal. Each flow fixes the direction, except reimbursement, which goes
 * either way. The pair is stored as two ordinary TRANSFER legs (source negative,
 * destination positive) sharing a `transferGroupId` — the id of the `WorkspaceTransfer`
 * row — so every existing total keeps reading transfers by their sign, and each
 * workspace only ever sees its own leg.
 */

export const WORKSPACE_TRANSFER_FLOWS = [
  "COMPENSATION",
  "CONTRIBUTION",
  "REIMBURSEMENT",
  "WITHDRAWAL",
] as const;

export type WorkspaceTransferFlow = (typeof WORKSPACE_TRANSFER_FLOWS)[number];

export const WORKSPACE_TRANSFER_FLOW_LABELS: Record<WorkspaceTransferFlow, string> = {
  COMPENSATION: "Rémunération",
  CONTRIBUTION: "Apport",
  REIMBURSEMENT: "Remboursement",
  WITHDRAWAL: "Prélèvement",
};

export const WORKSPACE_TRANSFER_DIRECTIONS = [
  "COMPANY_TO_PERSONAL",
  "PERSONAL_TO_COMPANY",
] as const;

export type WorkspaceTransferDirection = (typeof WORKSPACE_TRANSFER_DIRECTIONS)[number];

export const WORKSPACE_TRANSFER_DIRECTION_LABELS: Record<WorkspaceTransferDirection, string> = {
  COMPANY_TO_PERSONAL: "Entreprise → personnel/famille",
  PERSONAL_TO_COMPANY: "Personnel/famille → entreprise",
};

export type WorkspaceTransferSide = "COMPANY" | "PERSONAL";

/**
 * Which side the money leaves. Compensation and withdrawal leave the company,
 * contribution leaves the personal side, and reimbursement names its direction.
 */
export function workspaceTransferSourceSide(
  flow: WorkspaceTransferFlow,
  direction?: WorkspaceTransferDirection,
): WorkspaceTransferSide {
  if (flow === "CONTRIBUTION") {
    return "PERSONAL";
  }

  if (flow === "REIMBURSEMENT") {
    return direction === "PERSONAL_TO_COMPANY" ? "PERSONAL" : "COMPANY";
  }

  return "COMPANY";
}

/** The explicit direction of a flow from its source side (reimbursement both ways). */
export function workspaceTransferDirection(
  flow: WorkspaceTransferFlow,
  sourceSide: WorkspaceTransferSide,
): WorkspaceTransferDirection {
  if (flow === "CONTRIBUTION") {
    return "PERSONAL_TO_COMPANY";
  }

  if (flow === "REIMBURSEMENT" && sourceSide === "PERSONAL") {
    return "PERSONAL_TO_COMPANY";
  }

  return "COMPANY_TO_PERSONAL";
}

/**
 * Why these two workspace kinds cannot exchange a transfer, or `null` when they can.
 * Exactly one side must be a company workspace; the other is personal or family.
 */
export function workspaceTransferKindsError(
  fromKind: WorkspaceKind,
  toKind: WorkspaceKind,
): string | null {
  if ((fromKind === "COMPANY") === (toKind === "COMPANY")) {
    return "Un virement entre espaces relie une entreprise à un espace personnel ou familial : rien d'autre ne traverse la frontière.";
  }

  return null;
}

/**
 * Payload of one cross-workspace transfer, entered from one side of the boundary.
 *
 * Amounts are positive magnitudes and the two accounts live in their own workspaces;
 * the server derives each account's workspace from the account row, so no workspace
 * identifier is trusted from the browser. `direction` is required for a reimbursement.
 */
export const workspaceTransferInputSchema = z
  .object({
    flow: z.enum(WORKSPACE_TRANSFER_FLOWS),
    companyAccountId: z.string().trim().min(1, "Un compte de l'entreprise est requis."),
    personalAccountId: z
      .string()
      .trim()
      .min(1, "Un compte personnel ou familial est requis."),
    direction: z.enum(WORKSPACE_TRANSFER_DIRECTIONS).optional(),
    amount: amount.refine(
      (value) => value.greaterThan(0),
      "Le montant du virement doit être supérieur à zéro.",
    ),
    operationDate: requiredDate,
    label: optionalText(200, "Le libellé est limité à 200 caractères."),
    notes: optionalText(2000, "Les notes sont limitées à 2000 caractères."),
  })
  .refine((value) => value.companyAccountId !== value.personalAccountId, {
    message: "Les comptes d'entreprise et personnel doivent être différents.",
    path: ["personalAccountId"],
  })
  .refine((value) => value.flow !== "REIMBURSEMENT" || value.direction !== undefined, {
    message: "Choisissez le sens du remboursement.",
    path: ["direction"],
  });

export type WorkspaceTransferInput = z.input<typeof workspaceTransferInputSchema>;
export type ValidatedWorkspaceTransferInput = z.output<typeof workspaceTransferInputSchema>;
