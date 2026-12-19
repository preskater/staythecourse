import { describe, expect, it } from "vitest";
import {
  canUndo,
  isProposalOpen,
  isSnoozeDays,
  snoozeDeadline,
  type RecommendationDecisionRecord,
} from "./domain";

/**
 * Recommendation lifecycle helpers (M17-01). Pure rules: which proposals are open,
 * when undo is allowed, and how long a snooze lasts. Fictitious data only.
 */

const NOW = new Date("2026-11-15T10:00:00.000Z");

function decision(
  overrides: Partial<Pick<RecommendationDecisionRecord, "status" | "snoozedUntil">>,
): Pick<RecommendationDecisionRecord, "status" | "snoozedUntil"> {
  return { status: "ACCEPTED", snoozedUntil: null, ...overrides };
}

describe("isProposalOpen", () => {
  it("keeps a proposal with no decision or an undone one open", () => {
    expect(isProposalOpen(null, NOW)).toBe(true);
    expect(isProposalOpen(decision({ status: "UNDONE" }), NOW)).toBe(true);
  });

  it("hides accepted and dismissed decisions", () => {
    expect(isProposalOpen(decision({ status: "ACCEPTED" }), NOW)).toBe(false);
    expect(isProposalOpen(decision({ status: "DISMISSED" }), NOW)).toBe(false);
  });

  it("hides a snoozed proposal until its deadline, then re-opens it", () => {
    const future = new Date(NOW.getTime() + 1);
    const past = new Date(NOW.getTime() - 1);

    expect(isProposalOpen(decision({ status: "SNOOZED", snoozedUntil: future }), NOW)).toBe(
      false,
    );
    // Exactly at the deadline the proposal is open again.
    expect(isProposalOpen(decision({ status: "SNOOZED", snoozedUntil: NOW }), NOW)).toBe(
      true,
    );
    expect(isProposalOpen(decision({ status: "SNOOZED", snoozedUntil: past }), NOW)).toBe(
      true,
    );
    expect(isProposalOpen(decision({ status: "SNOOZED", snoozedUntil: null }), NOW)).toBe(
      true,
    );
  });
});

describe("canUndo", () => {
  it("allows undo only while the acceptance is the latest decision", () => {
    expect(canUndo("ACCEPTED")).toBe(true);
    expect(canUndo("DISMISSED")).toBe(false);
    expect(canUndo("SNOOZED")).toBe(false);
    expect(canUndo("UNDONE")).toBe(false);
  });
});

describe("snooze helpers", () => {
  it("offers only 7 and 30 day deadlines", () => {
    expect(isSnoozeDays(7)).toBe(true);
    expect(isSnoozeDays(30)).toBe(true);
    expect(isSnoozeDays(1)).toBe(false);
    expect(isSnoozeDays("7")).toBe(false);
  });

  it("computes the deadline from the provided instant", () => {
    expect(snoozeDeadline(NOW, 7).toISOString()).toBe("2026-11-22T10:00:00.000Z");
    expect(snoozeDeadline(NOW, 30).toISOString()).toBe("2026-12-15T10:00:00.000Z");
  });
});
