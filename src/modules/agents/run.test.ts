import { describe, expect, it } from "vitest";
import { AgentRunSignalKind } from "@/generated/prisma/enums";
import {
  AGENT_RUN_SIGNAL_KINDS,
  InvalidAgentRunError,
  missingRunFields,
  validateAgentRun,
} from "./run";

const base = { externalRef: "run-1", agentVersionId: "version-1" };

describe("validateAgentRun", () => {
  it("keeps absent and null fields unknown, never zero", () => {
    const run = validateAgentRun({ ...base, inputTokens: null, retries: 0 });

    expect(run.inputTokens).toBeUndefined();
    expect(run.outputTokens).toBeUndefined();
    expect(run.retries).toBe(0);
    expect(run.deliveryLinks).toEqual([]);
    expect(run.signals).toEqual([]);
    expect(run.costEntryIds).toEqual([]);
  });

  it("normalises a full report", () => {
    const run = validateAgentRun({
      ...base,
      traceId: " trace-abc ",
      startedAt: "2026-11-20T10:00:00+01:00",
      endedAt: "2026-11-20T09:05:00Z",
      result: "SUCCEEDED",
      deliveryLinks: ["https://github.com/org/api/pull/12", "https://github.com/org/api/pull/12"],
      costEntryIds: ["cost-1", "cost-1"],
    });

    expect(run.traceId).toBe("trace-abc");
    expect(run.startedAt?.toISOString()).toBe("2026-11-20T09:00:00.000Z");
    expect(run.deliveryLinks).toEqual(["https://github.com/org/api/pull/12"]);
    expect(run.costEntryIds).toEqual(["cost-1"]);
  });

  it("parses optional prompt and completion content without storing it as metadata", () => {
    expect(validateAgentRun(base).content).toBeUndefined();
    expect(validateAgentRun({ ...base, prompt: "Hello", completion: "World" }).content).toEqual({
      prompt: "Hello",
      completion: "World",
    });
    expect(validateAgentRun({ ...base, prompt: "Hello" }).content).toEqual({ prompt: "Hello" });
  });

  it("parses an optional paired source connection and refuses partial or unknown values", () => {
    expect(
      validateAgentRun({
        ...base,
        sourceConnectionKind: "INTEGRATION",
        sourceConnectionId: " int-1 ",
      }).sourceConnection,
    ).toEqual({ kind: "INTEGRATION", id: "int-1" });
    expect(
      validateAgentRun({ ...base, sourceConnectionKind: "AI_CONNECTION", sourceConnectionId: "ai-1" })
        .sourceConnection,
    ).toEqual({ kind: "AI_CONNECTION", id: "ai-1" });
    expect(validateAgentRun(base).sourceConnection).toBeUndefined();

    expect(() => validateAgentRun({ ...base, sourceConnectionId: "int-1" })).toThrow(/together/);
    expect(() =>
      validateAgentRun({ ...base, sourceConnectionKind: "INTEGRATION" }),
    ).toThrow(/together/);
    expect(() =>
      validateAgentRun({
        ...base,
        sourceConnectionKind: "BANK",
        sourceConnectionId: "int-1",
      }),
    ).toThrow(/expected one of/);
  });

  it("still refuses fields outside the closed run contract", () => {
    expect(() => validateAgentRun({ ...base, body: "Hello" })).toThrow(/not part of the run metadata/);
    expect(() => validateAgentRun({ ...base, extra: "World" })).toThrow(InvalidAgentRunError);
  });

  it("refuses invalid content values before any consent check", () => {
    expect(() => validateAgentRun({ ...base, prompt: 42 })).toThrow(/expected text/);
    expect(() => validateAgentRun({ ...base, completion: "" })).toThrow(/is empty/);
    expect(() => validateAgentRun({ ...base, prompt: "a\u0000b" })).toThrow(/NUL/);
    expect(() => validateAgentRun({ ...base, prompt: "x".repeat(200_001) })).toThrow(/at most/);
  });

  it("refuses credentials in references and links", () => {
    expect(() => validateAgentRun({ ...base, traceId: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz" })).toThrow(/credential/);
    expect(() => validateAgentRun({ ...base, deliveryLinks: ["https://user:pass@gitlab.example.test/x"] })).toThrow(
      /credentials/,
    );
    expect(() => validateAgentRun({ ...base, deliveryLinks: ["javascript:alert(1)"] })).toThrow(/http/);
  });

  it("validates and deduplicates quality signals", () => {
    const defect = { kind: "DEFECT", url: "https://github.com/org/api/issues/7" };
    const run = validateAgentRun({
      ...base,
      signals: [defect, defect, { kind: "REVERT", url: "https://github.com/org/api/commit/abc" }],
    });

    expect(run.signals).toEqual([defect, { kind: "REVERT", url: "https://github.com/org/api/commit/abc" }]);
    expect([...AGENT_RUN_SIGNAL_KINDS]).toEqual(Object.values(AgentRunSignalKind));
  });

  it("refuses unknown signal kinds, extra fields and unsafe URLs", () => {
    expect(() => validateAgentRun({ ...base, signals: [{ kind: "REWORK", url: "https://example.test/x" }] })).toThrow(
      /expected one of/,
    );
    expect(() =>
      validateAgentRun({ ...base, signals: [{ kind: "DEFECT", url: "https://example.test/x", label: "crash" }] }),
    ).toThrow(/signal contract/);
    expect(() =>
      validateAgentRun({ ...base, signals: [{ kind: "DEFECT", url: "https://user:pass@example.test/x" }] }),
    ).toThrow(/credentials/);
    expect(() => validateAgentRun({ ...base, signals: "DEFECT" })).toThrow(/list/);
  });

  it("refuses bad counts, dates and results", () => {
    expect(() => validateAgentRun({ ...base, toolCalls: -1 })).toThrow(/non-negative/);
    expect(() => validateAgentRun({ ...base, inputTokens: 1.5 })).toThrow(/non-negative/);
    expect(() => validateAgentRun({ ...base, startedAt: "2026-11-20" })).toThrow(/time zone/);
    expect(() =>
      validateAgentRun({ ...base, startedAt: "2026-11-20T10:00:00Z", endedAt: "2026-11-20T09:00:00Z" }),
    ).toThrow(/before/);
    expect(() => validateAgentRun({ ...base, result: "PARTIAL" })).toThrow(/unknown result/);
    expect(() => validateAgentRun({ agentVersionId: "version-1" })).toThrow(/externalRef/);
  });
});

describe("missingRunFields", () => {
  it("lists unknown tracked fields; zero counts as known", () => {
    expect(
      missingRunFields({
        traceId: "t",
        startedAt: new Date(),
        endedAt: null,
        inputTokens: 0,
        outputTokens: 0,
        retries: 0,
        toolCalls: 0,
        result: "FAILED",
        initiator: undefined,
      }),
    ).toEqual(["endedAt", "initiator"]);
  });
});
