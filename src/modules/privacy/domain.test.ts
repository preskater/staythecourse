import { describe, expect, it } from "vitest";
import {
  effectiveConnectionConsent,
  InvalidCapturedContentError,
  MAX_CAPTURED_CONTENT_LENGTH,
  validateCapturedContent,
} from "./domain";

describe("validateCapturedContent", () => {
  it("returns undefined when neither field is present", () => {
    expect(validateCapturedContent(undefined, undefined)).toBeUndefined();
    expect(validateCapturedContent(null, null)).toBeUndefined();
  });

  it("keeps prompt and completion as provided", () => {
    expect(validateCapturedContent(" Hello\n", "Done")).toEqual({
      prompt: " Hello\n",
      completion: "Done",
    });
    expect(validateCapturedContent("Prompt only", undefined)).toEqual({ prompt: "Prompt only" });
    expect(validateCapturedContent(null, "Completion only")).toEqual({ completion: "Completion only" });
  });

  it("accepts a value at the maximum length", () => {
    expect(validateCapturedContent("x".repeat(MAX_CAPTURED_CONTENT_LENGTH), undefined)).toEqual({
      prompt: "x".repeat(MAX_CAPTURED_CONTENT_LENGTH),
    });
  });

  it("refuses wrong types, empty strings, NUL characters and oversized values", () => {
    expect(() => validateCapturedContent(42, undefined)).toThrow(InvalidCapturedContentError);
    expect(() => validateCapturedContent(undefined, "")).toThrow(/is empty/);
    expect(() => validateCapturedContent("a\u0000b", undefined)).toThrow(/NUL/);
    expect(() => validateCapturedContent("x".repeat(MAX_CAPTURED_CONTENT_LENGTH + 1), undefined)).toThrow(
      /at most/,
    );
  });
});

describe("effectiveConnectionConsent", () => {
  it("requires both the workspace and the connection flag", () => {
    expect(effectiveConnectionConsent(true, true)).toBe(true);
    expect(effectiveConnectionConsent(true, false)).toBe(false);
    expect(effectiveConnectionConsent(false, true)).toBe(false);
    expect(effectiveConnectionConsent(false, false)).toBe(false);
  });
});
