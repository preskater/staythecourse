import Decimal from "decimal.js";
import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { upsertAiBudget } from "@/modules/ai-costs/repository";
import { recordAuditEventSafely } from "@/modules/audit/repository";
import type { ModelRef } from "./config";
import {
  InvalidAgentPolicyError,
  validateAgentCeiling,
  validateAgentPolicy,
  validateAgentPolicyOverride,
  type AgentPolicyInput,
  type AgentPolicyOverrideInput,
  type AgentPolicyOverrideKind,
} from "./policy";
import { AgentNotFoundError } from "./repository";

/**
 * Agent policy persistence (M13-06), workspace-scoped.
 *
 * The policy is mutable: every write is audited, but no history row is kept, so the
 * current values cannot reconstruct what applied to an older run. That is deliberate:
 * M13-01 versions define the agent's own model policy; this table is a guardrail
 * record, not a configuration version.
 *
 * The spend ceiling is an `AiBudget` row with `dimension = "agent"` (M12-03), written
 * through the AI costs repository so its amount/currency rules and limit apply. This
 * module never stores a second copy of the ceiling.
 *
 * Authorization is the caller's job: the repository checks that the agent belongs to
 * the workspace and that the actor is a member, not that the actor holds a permission.
 */

const POLICY_SELECT = {
  agentId: true,
  allowedModels: true,
  thresholdPercent: true,
  overrunMarginPercent: true,
  updatedAt: true,
} as const;

const OVERRIDE_SELECT = {
  id: true,
  agentId: true,
  kind: true,
  reason: true,
  actorId: true,
  periodStart: true,
  periodEnd: true,
  createdAt: true,
} as const;

type PolicyRow = {
  agentId: string;
  allowedModels: unknown;
  thresholdPercent: Decimal | null;
  overrunMarginPercent: Decimal | null;
  updatedAt: Date;
};

type OverrideRow = {
  id: string;
  agentId: string;
  kind: string;
  reason: string;
  actorId: string;
  periodStart: Date | null;
  periodEnd: Date | null;
  createdAt: Date;
};

export type AgentPolicyRecord = {
  agentId: string;
  allowedModels: ModelRef[];
  thresholdPercent: Decimal | null;
  overrunMarginPercent: Decimal | null;
  updatedAt: Date;
};

export type AgentPolicyOverrideRecord = {
  id: string;
  agentId: string;
  kind: AgentPolicyOverrideKind;
  reason: string;
  actorId: string;
  periodStart: Date | null;
  periodEnd: Date | null;
  createdAt: Date;
};

/** Per-agent alert percentages; `null` means the workspace rule applies. */
export type AgentBudgetThresholds = {
  thresholdPercent: Decimal | null;
  overrunMarginPercent: Decimal | null;
};

function toPolicy(row: PolicyRow): AgentPolicyRecord {
  // Re-validated on read: a malformed stored row fails loudly instead of being used.
  const values = validateAgentPolicy({
    allowedModels: row.allowedModels,
    thresholdPercent: row.thresholdPercent?.toString() ?? null,
    overrunMarginPercent: row.overrunMarginPercent?.toString() ?? null,
  });

  return { agentId: row.agentId, ...values, updatedAt: row.updatedAt };
}

function toOverride(row: OverrideRow): AgentPolicyOverrideRecord {
  const values = validateAgentPolicyOverride({
    kind: row.kind,
    reason: row.reason,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
  });

  return {
    id: row.id,
    agentId: row.agentId,
    kind: values.kind,
    reason: values.reason,
    actorId: row.actorId,
    periodStart: values.periodStart,
    periodEnd: values.periodEnd,
    createdAt: row.createdAt,
  };
}

async function assertAgent(workspaceId: string, agentId: string): Promise<void> {
  const agent = await getPrisma().agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { id: true },
  });
  if (!agent) throw new AgentNotFoundError();
}

async function assertMember(workspaceId: string, actorId: string): Promise<void> {
  const member = await getPrisma().workspaceMember.findFirst({
    where: { workspaceId, userId: actorId },
    select: { id: true },
  });
  if (!member) throw new InvalidAgentPolicyError("actorId", "is not a member of this workspace");
}

function policyData(workspaceId: string, agentId: string, input: AgentPolicyInput) {
  const values = validateAgentPolicy(input);

  return {
    values,
    data: {
      workspaceId,
      agentId,
      allowedModels: values.allowedModels as Prisma.InputJsonValue,
      thresholdPercent: values.thresholdPercent?.toFixed(2) ?? null,
      overrunMarginPercent: values.overrunMarginPercent?.toFixed(2) ?? null,
    },
  };
}

/** Creates or replaces the current policy of one agent. */
export async function saveAgentPolicy(
  workspaceId: string,
  actorId: string,
  agentId: string,
  input: AgentPolicyInput,
): Promise<AgentPolicyRecord> {
  const { values, data } = policyData(workspaceId, agentId, input);
  await assertAgent(workspaceId, agentId);
  await assertMember(workspaceId, actorId);

  const row = await getPrisma().agentPolicy.upsert({
    where: { agentId },
    create: data,
    update: {
      allowedModels: data.allowedModels,
      thresholdPercent: data.thresholdPercent,
      overrunMarginPercent: data.overrunMarginPercent,
    },
    select: POLICY_SELECT,
  });

  await recordAuditEventSafely({
    workspaceId,
    actorId,
    action: "agent.policy_write",
    entityType: "AGENT_POLICY",
    entityId: agentId,
    outcome: "SUCCESS",
    metadata: {
      allowedModels: values.allowedModels.length,
      hasThresholds: values.thresholdPercent !== null || values.overrunMarginPercent !== null,
    },
  });

  return toPolicy(row);
}

/** The policy of one agent, or `null` when none was written yet. */
export async function getAgentPolicy(workspaceId: string, agentId: string): Promise<AgentPolicyRecord | null> {
  const row = await getPrisma().agentPolicy.findFirst({
    where: { workspaceId, agentId },
    select: POLICY_SELECT,
  });

  return row ? toPolicy(row) : null;
}

/** Sets or replaces the agent's monthly ceiling (an `AiBudget` with dimension agent). */
export async function saveAgentCeiling(
  workspaceId: string,
  actorId: string,
  agentId: string,
  input: { amount: unknown; currency: unknown },
): Promise<{ id: string; created: boolean }> {
  const ceiling = validateAgentCeiling(agentId, input);
  await assertAgent(workspaceId, agentId);
  await assertMember(workspaceId, actorId);

  const saved = await upsertAiBudget(workspaceId, {
    dimension: "agent",
    dimensionValue: agentId,
    amount: ceiling.amount,
    currency: ceiling.currency,
  });

  await recordAuditEventSafely({
    workspaceId,
    actorId,
    action: "agent.ceiling_write",
    entityType: "AGENT_POLICY",
    entityId: agentId,
    outcome: "SUCCESS",
    metadata: { currency: ceiling.currency, created: saved.created },
  });

  return saved;
}

/** Removes every ceiling of one agent (one per currency). Returns the removed count. */
export async function clearAgentCeiling(
  workspaceId: string,
  actorId: string,
  agentId: string,
): Promise<number> {
  await assertAgent(workspaceId, agentId);
  await assertMember(workspaceId, actorId);

  const { count } = await getPrisma().aiBudget.deleteMany({
    where: { workspaceId, dimension: "agent", dimensionValue: agentId },
  });

  await recordAuditEventSafely({
    workspaceId,
    actorId,
    action: "agent.ceiling_write",
    entityType: "AGENT_POLICY",
    entityId: agentId,
    outcome: "SUCCESS",
    metadata: { removed: count > 0 },
  });

  return count;
}

/** Records one exception; the reason and actor stay in the row, never in the audit metadata. */
export async function recordAgentPolicyOverride(
  workspaceId: string,
  actorId: string,
  agentId: string,
  input: AgentPolicyOverrideInput,
): Promise<AgentPolicyOverrideRecord> {
  const values = validateAgentPolicyOverride(input);
  await assertAgent(workspaceId, agentId);
  await assertMember(workspaceId, actorId);

  const row = await getPrisma().agentPolicyOverride.create({
    data: {
      workspaceId,
      agentId,
      kind: values.kind,
      reason: values.reason,
      actorId,
      periodStart: values.periodStart,
      periodEnd: values.periodEnd,
    },
    select: OVERRIDE_SELECT,
  });

  await recordAuditEventSafely({
    workspaceId,
    actorId,
    action: "agent.override_create",
    entityType: "AGENT_OVERRIDE",
    entityId: row.id,
    outcome: "SUCCESS",
    metadata: { kind: values.kind, hasPeriod: values.periodStart !== null },
  });

  return toOverride(row);
}

/** Newest first, bounded; `agentId` omitted reads every agent of the workspace. */
export async function listAgentPolicyOverrides(
  workspaceId: string,
  agentId?: string,
): Promise<AgentPolicyOverrideRecord[]> {
  const rows = await getPrisma().agentPolicyOverride.findMany({
    where: { workspaceId, ...(agentId ? { agentId } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 500,
    select: OVERRIDE_SELECT,
  });

  return rows.map(toOverride);
}

/** Thresholds used by the alert pass for agent-dimension budgets. */
export async function listAgentBudgetThresholds(
  workspaceId: string,
): Promise<Map<string, AgentBudgetThresholds>> {
  const rows = await getPrisma().agentPolicy.findMany({
    where: { workspaceId },
    select: { agentId: true, thresholdPercent: true, overrunMarginPercent: true },
  });

  return new Map(
    rows.map((row) => [
      row.agentId,
      {
        thresholdPercent: row.thresholdPercent === null ? null : new Decimal(row.thresholdPercent.toString()),
        overrunMarginPercent:
          row.overrunMarginPercent === null ? null : new Decimal(row.overrunMarginPercent.toString()),
      },
    ]),
  );
}
