// Quarantine for untrusted strings returned by Gemini. Strips control chars,
// invisible Unicode, ANSI escapes; truncates; logs once. Returns `void` on
// purpose: a return value would tempt callers to inline the result into an
// Error message, which would re-leak the untrusted text into MCP tool output.

export type LogFn = (level: string, message: string) => void;

const ANSI_CSI = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const ANSI_ESC = /\x1b[@-_]/g;
// Strip C0 controls except \n (LF) and \t (HT). Also strips DEL.
const C0_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;
const BIDI_OVERRIDES = /[‪-‮⁦-⁩]/g;
const ZERO_WIDTH = /[​-‍﻿]/g;
const MAX_LEN = 500;

export function quarantineModelText(raw: string | undefined, logger: LogFn): void {
  try {
    if (!raw) return;
    let s = raw
      .replace(ANSI_CSI, "")
      .replace(ANSI_ESC, "")
      .replace(C0_CONTROLS, "")
      .replace(BIDI_OVERRIDES, "")
      .replace(ZERO_WIDTH, "");
    if (s.length > MAX_LEN) s = s.slice(0, MAX_LEN) + "… [truncated]";
    logger("warn", "Model returned text instead of image");
    logger("debug", `Quarantined model text: ${s}`);
  } catch {
    // Sanitization must never throw — the caller still throws a generic error.
    logger("warn", "Failed to quarantine model text");
  }
}

// Allowlist of known-safe error message prefixes thrown by our own code. Any
// caught error with a `.message` starting with one of these is passed through
// to MCP tool output verbatim; anything else (SDK errors, syscall errors with
// embedded paths from outside our trust boundary, raw rejection strings, etc.)
// is replaced with a generic message and only the raw text is logged.
const SAFE_ERROR_PREFIXES = [
  "Gemini API timeout",
  "Image model is currently overloaded",
  "Image generation blocked by Gemini safety filters",
  "Image editing blocked by Gemini safety filters",
  "No content returned from Gemini API",
  "Model did not return an image",
  "Model did not return an edited image",
  "No image data returned",
  "Filename must",
  "Output directory must be within",
  "Image path must be within",
  "Image path is not a file",
  "Image file exceeds",
  "Unsupported image format",
  "Too many filename collisions",
  "Rate limit reached",
  "agy rate limit reached",
  "agy image generation failed",
  "Not supported:",
  "Image decomposition blocked by Gemini safety filters",
  "Model did not return a decomposed image",
  "Mask must",
] as const;

/**
 * Return a message safe to embed in MCP tool output. If `raw` matches a known
 * static prefix from our own throws, pass it through; otherwise log the raw
 * text and return a generic placeholder. Treat all caught errors as untrusted
 * unless they're explicitly allowlisted — the cost of a less-helpful error
 * message is small compared with leaking SDK / prompt-injection content into
 * the LLM-trusted MCP channel.
 */
export function safeErrorMessage(raw: string, logger: LogFn): string {
  if (SAFE_ERROR_PREFIXES.some((p) => raw.startsWith(p))) return raw;
  logger("error", `Suppressed unsafe error message: ${raw.slice(0, MAX_LEN)}`);
  return "Image generation failed due to an internal error. Check server logs.";
}
