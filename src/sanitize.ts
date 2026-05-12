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
