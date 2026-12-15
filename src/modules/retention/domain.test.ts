import { describe, expect, it } from "vitest";
import { CONTENT_RETENTION_DAYS } from "@/modules/privacy/domain";
import {
  AGENT_RUN_RETENTION_DAYS,
  AGGREGATE_RETENTION_DAYS,
  AUDIT_RETENTION_DAYS,
  COST_RETENTION_DAYS,
  defaultRetentionDays,
  DELIVERY_RETENTION_DAYS,
  effectiveRetentionDays,
  formatRetentionDays,
  isRetentionPolicyKey,
  MIN_AUDIT_RETENTION_DAYS,
  RETENTION_POLICIES,
  RETENTION_POLICY_KEYS,
  retentionDaysError,
  SYNC_RUN_RETENTION_DAYS,
} from "./domain";

describe("retention policy catalogue", () => {
  it("declares one definition per policy key with the documented defaults", () => {
    expect(RETENTION_POLICIES.map((definition) => definition.key)).toEqual([...RETENTION_POLICY_KEYS]);
    expect(defaultRetentionDays("sync_runs")).toBe(SYNC_RUN_RETENTION_DAYS);
    expect(defaultRetentionDays("delivery_history")).toBe(DELIVERY_RETENTION_DAYS);
    expect(defaultRetentionDays("agent_runs")).toBe(AGENT_RUN_RETENTION_DAYS);
    expect(defaultRetentionDays("prompts")).toBe(CONTENT_RETENTION_DAYS);
    expect(defaultRetentionDays("costs")).toBe(COST_RETENTION_DAYS);
    expect(defaultRetentionDays("financial_records")).toBeNull();
    expect(defaultRetentionDays("audit_events")).toBe(AUDIT_RETENTION_DAYS);
    expect(defaultRetentionDays("aggregates")).toBe(AGGREGATE_RETENTION_DAYS);
  });

  it("keeps the documented windows", () => {
    expect(SYNC_RUN_RETENTION_DAYS).toBe(90);
    expect(DELIVERY_RETENTION_DAYS).toBe(395);
    expect(AGENT_RUN_RETENTION_DAYS).toBe(365);
    expect(CONTENT_RETENTION_DAYS).toBe(30);
    expect(COST_RETENTION_DAYS).toBe(3650);
    expect(AUDIT_RETENTION_DAYS).toBe(365);
    expect(AGGREGATE_RETENTION_DAYS).toBe(365);
    expect(MIN_AUDIT_RETENTION_DAYS).toBe(365);
  });

  it("recognises only known policy keys", () => {
    expect(isRetentionPolicyKey("prompts")).toBe(true);
    expect(isRetentionPolicyKey("unknown")).toBe(false);
    expect(isRetentionPolicyKey(null)).toBe(false);
  });
});

describe("retentionDaysError", () => {
  it("accepts positive bounded integers", () => {
    expect(retentionDaysError("prompts", 1)).toBeNull();
    expect(retentionDaysError("prompts", 30)).toBeNull();
    expect(retentionDaysError("audit_events", 365)).toBeNull();
  });

  it("refuses non-integers, zero and values above the maximum", () => {
    expect(retentionDaysError("prompts", 1.5)).toMatch(/entier/);
    expect(retentionDaysError("prompts", 0)).toMatch(/Entre 1/);
    expect(retentionDaysError("prompts", 36_501)).toMatch(/Entre 1/);
    expect(retentionDaysError("prompts", "30")).toMatch(/entier/);
  });

  it("protects the audit trail with a one-year minimum", () => {
    expect(retentionDaysError("audit_events", 364)).toMatch(/365/);
  });
});

describe("effectiveRetentionDays", () => {
  it("uses the default when no override row exists", () => {
    expect(effectiveRetentionDays("sync_runs", new Map())).toBe(90);
    expect(effectiveRetentionDays("financial_records", new Map())).toBeNull();
  });

  it("honours a custom override and an explicit never", () => {
    expect(effectiveRetentionDays("sync_runs", new Map([["sync_runs", 30]]))).toBe(30);
    expect(effectiveRetentionDays("prompts", new Map([["prompts", null]]))).toBeNull();
    expect(effectiveRetentionDays("financial_records", new Map([["financial_records", 3650]]))).toBe(3650);
  });
});

describe("formatRetentionDays", () => {
  it("formats days and never", () => {
    expect(formatRetentionDays(null)).toBe("Jamais");
    expect(formatRetentionDays(1)).toBe("1 jour");
    expect(formatRetentionDays(30)).toBe("30 jours");
  });
});
