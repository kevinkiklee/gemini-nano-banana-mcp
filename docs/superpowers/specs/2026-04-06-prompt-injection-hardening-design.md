# Prompt Injection Hardening — Design

**Date:** 2026-04-06
**Scope:** Phase 1 of security hardening. Phase 2 (HTTP transport hardening) will follow as a separate spec.

## Problem

`gemini-nano-banana-mcp` is an MCP server exposing a `generate_image` tool to LLM agents (e.g. Claude Code). It has several existing defenses (prompt secret scanner, filename sanitizer, `$HOME`-confined output dir, rate limiter), but audit of the current code surfaced three gaps:

1. **Untrusted model text leaks into tool output.** When Gemini returns a text part instead of an image (e.g. safety-filter decline), `src/gemini.ts` embeds that raw text into a thrown `Error` whose message is then surfaced through `src/server/server.ts` as tool output (`content[].text`). Tool output is treated as trusted context by the calling LLM, so this is a live indirect prompt injection vector: an attacker who controls the user prompt can influence what text comes back from Gemini and thus what the calling agent reads as authoritative output.
2. **No control-character sanitization** on anything model-returned. ANSI escapes, Unicode bidi overrides, and zero-width characters can be used to smuggle invisible instructions or spoof output to the operator's terminal logs.
3. **Secret scanner coverage is thin.** The existing 14 patterns miss AWS keys, JWTs, Bearer tokens, PEM private key blocks, database connection URIs, Google service-account JSON fragments, and several common third-party API key shapes (Anthropic, Stripe, GitLab). These are all credentials an attacker might try to exfiltrate by stuffing them into a prompt.

Out of scope for this pass:
- HTTP transport hardening (auth, CORS, request size limits) — deferred to Phase 2.
- Aggressive jailbreak-phrase detection or elaborate prompt framing. Image models don't execute text instructions the way text LLMs do, and the only text response path (safety declines) is fully quarantined by fix 1. A single lightweight prompt prefix is the only framing change.

## Goals

- No model-returned string ever flows into tool output (`content[].text`) or into caller-visible error messages.
- All surfaces that accept user-supplied prompts scan for a materially wider range of credential shapes.
- Changes preserve existing behavior for non-malicious prompts (no new false positives on normal creative descriptions beyond what the scanner already rejects).
- No file exceeds the project's 150-line convention.

## Non-goals

- Preventing Gemini itself from generating policy-violating images. Gemini's own safety filters own that.
- Detecting every possible jailbreak phrase. The design explicitly rejects blocklist-based jailbreak detection as brittle and low-value for image models.
- Defending the HTTP transport. Covered in Phase 2.

## Design

### Current on-disk layout (for reference)

```
src/
├── gemini.ts            ← unchanged location
├── gemini.test.ts
├── security.ts          ← unchanged location
├── security.test.ts
├── utils.ts
├── utils.test.ts
└── server/
    ├── server.ts        ← has log() + createMcpServer(); imports "../gemini.js" etc.
    ├── index.ts         ← stdio entry point
    ├── http.ts          ← HTTP transport entry
    └── http-routes.ts   ← HTTP session tracking + route handlers
```

Note: the project's `CLAUDE.md` currently describes a flat `src/` layout and is out of date with the actual tree above. The `CLAUDE.md` update in this spec fixes those stale paths as well (see Modified files).

### Module layout (changes)

New files:
- **`src/sanitize.ts`** (~40 lines) — one exported helper `quarantineModelText(raw: string | undefined, logger: LogFn): void`. Strips control characters, truncates, logs the sanitized form via the injected logger. Returns nothing — the type signature enforces that callers cannot accidentally surface the text to tool output. `LogFn` is the same signature as `log()` in `src/server/server.ts`: `(level: string, message: string) => void`.
- **`src/sanitize.test.ts`** — unit tests for `quarantineModelText`.
- **`src/secret-patterns.ts`** (~60 lines) — exports `SECRET_PATTERNS` constant, extracted from `security.ts` to stay under the 150-line limit once new patterns are added.

Modified files:
- **`src/security.ts`** — imports `SECRET_PATTERNS` from `./secret-patterns.js`; otherwise unchanged. `scanForSecrets` and `RateLimiter` stay here.
- **`src/gemini.ts`** — `callGemini` gains an optional `logger?: LogFn` parameter (default: no-op). On the model-decline branch it calls `quarantineModelText()` (imported from `./sanitize.js`) and throws `new Error("Model did not return an image")` — no raw text, ever. Existing safety-filter decline message is already generic and stays as-is. The user prompt gets a fixed `"Image description: "` prefix prepended before being sent to Gemini.
- **`src/server/server.ts`** — passes `log` as the logger argument when calling `callGemini` (imported from `../gemini.js`). No other structural change.
- **`src/security.test.ts`** — adds positive-case tests for each new pattern and two false-positive guards (long slug-like strings, long single words) to confirm the base64 pattern doesn't regress.
- **`src/gemini.test.ts`** — existing "model declined" test updated to assert the new generic error message and that the injected mock logger received one `warn` and one `debug` call. One new test asserts that `contents` sent to Gemini starts with `"Image description: "`.
- **`CLAUDE.md`** — two changes: (1) adds a short "Security invariants" section documenting the "never embed untrusted strings in tool output" rule, and (2) updates the stale "Architecture" file list to reflect the actual `src/server/` subdirectory layout.

### Quarantine behavior (`sanitize.ts`)

`quarantineModelText` sanitization pipeline, applied in order:

1. Coerce `undefined` / empty → no-op return.
2. Strip ANSI CSI sequences: `/\x1b\[[0-9;?]*[a-zA-Z]/g`
3. Strip other ESC sequences: `/\x1b[@-_]/g`
4. Strip C0 controls except `\n` and `\t`: `/[\x00-\x08\x0b-\x1f\x7f]/g`
5. Strip Unicode bidi/format overrides: `/[\u202a-\u202e\u2066-\u2069]/g`
6. Strip zero-width characters: `/[\u200b-\u200d\ufeff]/g`
7. Truncate to 500 chars, appending `… [truncated]` if truncated.
8. Call `logger("warn", "Model returned text instead of image")` once.
9. Call `logger("debug", `Quarantined model text: ${sanitized}`)` — only visible at `LOG_LEVEL=debug`.

The function returns `void`. This is deliberate: a return value would tempt callers to inline the sanitized text into error messages, re-introducing the leak. The type system enforces the quarantine.

### Secret pattern additions (`secret-patterns.ts`)

Added on top of the existing 14:

| Pattern | Reason string |
|---|---|
| `/AKIA[0-9A-Z]{16}/` | AWS access key ID detected |
| `/ASIA[0-9A-Z]{16}/` | AWS session key ID detected |
| `/aws_secret_access_key/i` | AWS secret key reference detected |
| `/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/` | JWT detected |
| `/Bearer\s+[A-Za-z0-9._~+/=-]{20,}/` | Bearer token detected |
| `/-----BEGIN\s+(?:RSA\|EC\|DSA\|OPENSSH\|PGP\|ENCRYPTED\|PRIVATE)\s+(?:PRIVATE\s+)?KEY-----/` | PEM private key block detected |
| `/(?:postgres\|postgresql\|mysql\|mongodb(?:\+srv)?\|redis\|rediss):\/\/[^\s:@/]+:[^\s@/]+@/` | Database connection string with credentials detected |
| `/"type"\s*:\s*"service_account"/` | Google service account JSON fragment detected |
| `/sk-ant-[a-zA-Z0-9_-]{10,}/` | Anthropic API key detected |
| `/sk_(?:live\|test)_[a-zA-Z0-9]{20,}/` | Stripe secret key detected |
| `/rk_(?:live\|test)_[a-zA-Z0-9]{20,}/` | Stripe restricted key detected |
| `/glpat-[a-zA-Z0-9_-]{20,}/` | GitLab personal access token detected |

The existing `/[A-Za-z0-9+/=]{101,}/` base64 pattern is known to be aggressive but is **left untouched** in this pass — changing it is a separate concern.

### Prompt prefix (`gemini.ts`)

Before calling `client.models.generateContent`, `callGemini` wraps the prompt:

```ts
const framedPrompt = `Image description: ${prompt}`;
// ...
contents: framedPrompt,
```

That's the entire framing. No delimiters, no meta-instructions, no system prompt — Gemini image models can render prompt text into images, so elaborate framing is counterproductive. The six-token prefix anchors the prompt as a description rather than a command.

`generateFilename(prompt)` in `src/server/server.ts` keeps using the **unprefixed** prompt so filenames don't start with `image-description-…`.

### Error propagation invariant

New project invariant, documented in `CLAUDE.md`:

> Never embed model-returned strings, raw exception messages from external APIs, or other untrusted content into MCP tool output (`content[].text`). Tool output is treated as trusted context by the calling LLM. Thrown `Error` messages inside the tool handler are included in this rule — they eventually become tool output via `src/server/server.ts`'s error handler.

All existing `throw` sites were audited:
- `src/gemini.ts:108` — `"Image generation blocked by Gemini safety filters…"` — static string, safe.
- `src/gemini.ts:119` (current) — **UNSAFE**; fixed by this work.
- `src/gemini.ts:125` — `"No image data returned from Gemini API."` — static, safe.
- `src/gemini.ts:80` — `"Gemini API timeout after 60s"` — static, safe.
- `src/utils.ts` — `Error` throws contain sanitized filenames or user-supplied paths (which the user already supplied, so not a leak).

### Error handling

- `quarantineModelText` must never throw. If sanitization regexes somehow fail, the function swallows the error, logs a generic `"Failed to quarantine model text"` message via the logger, and returns. The caller still throws its generic `"Model did not return an image"` error.
- Logger callback is optional; default is a no-op so `callGemini` stays pure-function-testable without setting up loggers.
- All other error paths in `src/gemini.ts` and `src/server/server.ts` remain unchanged.

### Testing strategy

- **`sanitize.test.ts`** (new) — 6 tests:
  - Strips ANSI escape sequences
  - Strips C0 control characters
  - Strips Unicode bidi overrides
  - Strips zero-width characters
  - Truncates to 500 chars with marker
  - Calls logger with sanitized content (and does not return it)
- **`security.test.ts`** (extended) — one positive test per new pattern (12 tests), plus two false-positive guards:
  - Long slug like `super-long-descriptive-image-prompt-about-a-banana-in-space-with-stars` does **not** trigger the base64 pattern.
  - Single 120-char word (e.g. repeated `a`) does **not** trigger any new pattern.
- **`gemini.test.ts`** (modified + extended):
  - Existing "model declined" test now asserts `err.message === "Model did not return an image"` and that the injected mock logger received one `warn` and one `debug` call.
  - New test: asserts the Gemini client mock received `contents: "Image description: <original prompt>"`.

Total new test count: ~20. Existing tests stay passing.

### Rollout

This is a local dev tool with a single user. No migration, no feature flags, no staged rollout. After merge, `pnpm build` + Claude Code restart picks up the new behavior. Existing generated images are unaffected. Any caller relying on the old "Model declined: <reason>" format will get the new generic message instead — acceptable since that caller is `Claude Code` itself and the format was never a stable interface.

## Alternatives considered

- **Put quarantine logic in `src/server/server.ts` at the tool-output boundary.** Rejected: `src/gemini.ts` would still throw errors containing raw text, so the invariant would be enforced only at the very last step. Putting the quarantine in `src/gemini.ts` at the point where untrusted text is first extracted is stricter and lets the type signature of `quarantineModelText` (returns `void`) enforce the rule.
- **Aggressive jailbreak-phrase blocklist.** Rejected: brittle, high false-positive rate on legitimate creative prompts, and mostly redundant once fix 1 is in place.
- **`systemInstruction` parameter for prompt framing.** Not supported by Gemini image generation models per the official docs. Inline prefix used instead.
- **Elaborate delimiter wrapping** (e.g. `<user_prompt>...</user_prompt>`). Rejected: Gemini image models can render prompt text verbatim into images, so any meta-framing risks appearing in the output image.
- **Leave secret scanner alone.** Rejected: the expansion is cheap, additive, and catches a meaningfully larger set of real credentials.

## Risks

- **False positives on expanded patterns.** Mitigated by narrow regex shapes (e.g. AWS key prefix + length) and the false-positive guard tests. If a real prompt trips a new pattern, the failure mode is the same as existing scanner rejections: the caller gets a clear error and can rewrite the prompt.
- **`"Image description: "` prefix affects image output.** Low risk — six tokens of neutral framing, no instructions. If issues appear, the prefix is trivially removable.
- **Debug logs contain quarantined text.** Operator-visible, not caller-visible. Operators running with `LOG_LEVEL=debug` should already expect sensitive diagnostic output. Documented in CLAUDE.md.
