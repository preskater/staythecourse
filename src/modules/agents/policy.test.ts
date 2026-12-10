import { describe, expect, it } from "vitest";
import { AgentPolicyOverrideKind } from "@/generated/prisma/enums";
import {
  AGENT_POLICY_OVERRIDE_KINDS,
  InvalidAgentPolicyError,
  MAX_ALLOWED_MODELS,
  MAX_OVERRIDE_REASON_LENGTH,
  validateAgentCeiling,
  validateAgentPolicy,
  validateAgentPolicyOverride,
} from "./policy";

describe("validateAgentPolicy", () => {
  it("normalises models and leaves absent thresholds to the workspace rule", () => {
    const policy = validateAgentPolicy({
      allowedModels: [
        { provider: "OpenAI", model: "gpt-x" },
        { provider: "anthropic", model: "claude-x" },
        { provider: "openai", model: "gpt-x" },
      ],
    });

    expect(policy.allowedModels).toEqual([
      { provider: "anthropic", model: "claude-x" },
      { provider: "openai", model: "gpt-x" },
    ]);
    expect(policy.thresholdPercent).toBeNull();
    expect(policy.overrunMarginPercent).toBeNull();
  });

  it("accepts explicit percentages with a comma or a dot", () => {
    const policy = validateAgentPolicy({ thresholdPercent: "75,5", overrunMarginPercent: 10 });

    expect(policy.thresholdPercent?.toFixed(2)).toBe("75.50");
    expect(policy.overrunMarginPercent?.toFixed(2)).toBe("10.00");
  });

  it("refuses an oversized list, bad model references and bad percentages", () => {
    expect(() =>
      validateAgentPolicy({ allowedModels: Array.from({ length: MAX_ALLOWED_MODELS + 1 }, () => ({ provider: "p", model: "m" })) }),
    ).toThrow(/at most/);
    expect(() => validateAgentPolicy({ allowedModels: [{ provider: "p" }] })).toThrow(InvalidAgentPolicyError);
    expect(() => validateAgentPolicy({ thresholdPercent: -1 })).toThrow(/between 0/);
    expect(() => validateAgentPolicy({ thresholdPercent: 1001 })).toThrow(/between 0/);
    expect(() => validateAgentPolicy({ thresholdPercent: "1.234" })).toThrow(/two decimals/);
    expect(() => validateAgentPolicy({ overrunMarginPercent: "abc" })).toThrow(/number/);
  });

  it("matches the database enum exactly", () => {
    expect([...AGENT_POLICY_OVERRIDE_KINDS]).toEqual(Object.values(AgentPolicyOverrideKind));
  });
});

describe("validateAgentPolicyOverride", () => {
  it("keeps a trimmed reason and an ordered period", () => {
    const override = validateAgentPolicyOverride({
      kind: "CEILING",
      reason: "  Dépassement validé par le client  ",
      periodStart: new Date("2026-12-01T15:00:00Z"),
      periodEnd: new Date("2026-12-31T23:00:00Z"),
    });

    expect(override).toMatchObject({
      kind: "CEILING",
      reason: "Dépassement validé par le client",
      periodStart: new Date("2026-12-01T00:00:00Z"),
      periodEnd: new Date("2026-12-31T00:00:00Z"),
    });
  });

  it("accepts an open-ended override for both kinds", () => {
    expect(validateAgentPolicyOverride({ kind: "MODEL", reason: "Essai encadré" }).periodStart).toBeNull();
  });

  it("requires a plain, bounded reason", () => {
    expect(() => validateAgentPolicyOverride({ kind: "CEILING", reason: "   " })).toThrow(/required/);
    expect(() => validateAgentPolicyOverride({ kind: "CEILING", reason: "x".repeat(MAX_OVERRIDE_REASON_LENGTH + 1) })).toThrow(/at most/);
    expect(() => validateAgentPolicyOverride({ kind: "CEILING", reason: "line\nbreak" })).toThrow(/control/);
    expect(() =>
      validateAgentPolicyOverride({ kind: "CEILING", reason: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz" }),
    ).toThrow(/credential/);
  });

  it("refuses an unknown kind and an incomplete or reversed period", () => {
    expect(() => validateAgentPolicyOverride({ kind: "BUDGET", reason: "x" })).toThrow(/expected one of/);
    expect(() =>
      validateAgentPolicyOverride({ kind: "CEILING", reason: "x", periodStart: new Date("2026-12-01T00:00:00Z") }),
    ).toThrow(/both dates/);
    expect(() =>
      validateAgentPolicyOverride({
        kind: "CEILING",
        reason: "x",
        periodStart: new Date("2026-12-31T00:00:00Z"),
        periodEnd: new Date("2026-12-01T00:00:00Z"),
      }),
    ).toThrow(/before periodStart/);
  });
});

describe("validateAgentCeiling", () => {
  it("reuses the AI budget amount and currency rules", () => {
    const ceiling = validateAgentCeiling("agent-1", { amount: "200,00", currency: "EUR" });

    expect(ceiling.amount.toFixed(2)).toBe("200.00");
    expect(ceiling.currency).toBe("EUR");
  });

  it("refuses a zero amount and an unsupported currency", () => {
    expect(() => validateAgentCeiling("agent-1", { amount: "0", currency: "EUR" })).toThrow(InvalidAgentPolicyError);
    expect(() => validateAgentCeiling("agent-1", { amount: "10", currency: "XYZ" })).toThrow(InvalidAgentPolicyError);
  });
});
