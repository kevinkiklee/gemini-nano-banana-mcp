import { describe, it, expect, vi } from "vitest";
import { quarantineModelText, safeErrorMessage } from "./sanitize.js";

describe("quarantineModelText", () => {
  it("returns void and does not surface the raw text (caller cannot leak it)", () => {
    const log = vi.fn();
    const result = quarantineModelText("anything", log);
    expect(result).toBeUndefined();
  });

  it("calls logger with warn + debug", () => {
    const log = vi.fn();
    quarantineModelText("hello", log);
    expect(log).toHaveBeenCalledWith("warn", "Model returned text instead of image");
    expect(log).toHaveBeenCalledWith("debug", expect.stringContaining("Quarantined model text:"));
  });

  it("no-ops on undefined / empty input", () => {
    const log = vi.fn();
    quarantineModelText(undefined, log);
    quarantineModelText("", log);
    expect(log).not.toHaveBeenCalled();
  });

  it("strips ANSI CSI escape sequences", () => {
    const log = vi.fn();
    quarantineModelText("\x1b[31mRED\x1b[0m text", log);
    const debugCall = log.mock.calls.find((c) => c[0] === "debug");
    expect(debugCall?.[1]).toBe("Quarantined model text: RED text");
  });

  it("strips C0 control characters but keeps \\n and \\t", () => {
    const log = vi.fn();
    quarantineModelText("a\x00b\x07c\nd\te", log);
    const debugCall = log.mock.calls.find((c) => c[0] === "debug");
    expect(debugCall?.[1]).toBe("Quarantined model text: abc\nd\te");
  });

  it("strips Unicode bidi override characters", () => {
    const log = vi.fn();
    quarantineModelText("hello‮world⁩!", log);
    const debugCall = log.mock.calls.find((c) => c[0] === "debug");
    expect(debugCall?.[1]).toBe("Quarantined model text: helloworld!");
  });

  it("strips zero-width characters and BOM", () => {
    const log = vi.fn();
    quarantineModelText("a​b‌c‍d﻿e", log);
    const debugCall = log.mock.calls.find((c) => c[0] === "debug");
    expect(debugCall?.[1]).toBe("Quarantined model text: abcde");
  });

  it("truncates over 500 chars with marker", () => {
    const log = vi.fn();
    quarantineModelText("x".repeat(600), log);
    const debugCall = log.mock.calls.find((c) => c[0] === "debug");
    expect(debugCall?.[1]).toContain("… [truncated]");
    expect(debugCall?.[1].length).toBeLessThanOrEqual("Quarantined model text: ".length + 500 + "… [truncated]".length);
  });

  it("falls back to a generic warn log if sanitization itself throws", () => {
    const log = vi.fn();
    // Force a synchronous exception inside the replace chain. The function's
    // catch is defensive — it must never propagate, because the caller is
    // already in an error path.
    const evil = { replace: () => { throw new Error("boom"); } } as unknown as string;
    quarantineModelText(evil, log);
    expect(log).toHaveBeenCalledWith("warn", "Failed to quarantine model text");
  });
});

describe("safeErrorMessage", () => {
  it("passes through allowlisted error messages", () => {
    const log = vi.fn();
    expect(safeErrorMessage("Gemini API timeout after 60s", log)).toBe("Gemini API timeout after 60s");
    expect(safeErrorMessage("Filename must be 1-200 characters", log)).toBe("Filename must be 1-200 characters");
    expect(safeErrorMessage("Rate limit reached (20/hour). Try again in ~30 minutes.", log))
      .toContain("Rate limit reached");
    expect(log).not.toHaveBeenCalled();
  });

  it("replaces unknown error messages with a generic placeholder and logs the raw", () => {
    const log = vi.fn();
    const result = safeErrorMessage("ECONNREFUSED 127.0.0.1:443 from upstream SDK", log);
    expect(result).not.toContain("ECONNREFUSED");
    expect(result).toContain("internal error");
    expect(log).toHaveBeenCalledWith("error", expect.stringContaining("Suppressed unsafe error message"));
  });

  it("truncates the logged raw message to 500 chars", () => {
    const log = vi.fn();
    const raw = "untrusted text " + "x".repeat(1000);
    safeErrorMessage(raw, log);
    const logged = log.mock.calls[0][1];
    expect(logged.length).toBeLessThanOrEqual("Suppressed unsafe error message: ".length + 500);
  });
});
