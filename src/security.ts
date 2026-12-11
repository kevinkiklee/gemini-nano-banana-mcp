// Best-effort secret scanner. The goal isn't to be exhaustive — it's to catch
// the most common ways a developer might accidentally paste credentials into a
// prompt that then gets shipped to Google's servers. Patterns lean toward false
// positives (e.g. any `process.env.X` reference) because the cost of blocking a
// legitimate prompt is small (rephrase it) but leaking a key is permanent.
import { SECRET_PATTERNS } from "./secret-patterns.js";

/**
 * Returns a human-readable reason if the prompt looks like it contains a
 * secret, or `null` if it's clean. Returns on the first match — we don't
 * try to enumerate every issue, just block early.
 */
export function scanForSecrets(prompt: string): string | null {
  for (const { pattern, reason } of SECRET_PATTERNS) {
    if (pattern.test(prompt)) {
      return reason;
    }
  }
  return null;
}

const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * Sliding-window rate limiter. We keep an array of timestamps for every
 * recorded request and prune entries older than one hour on each `check()`.
 *
 * This is per-process, in-memory state — fine for stdio (one process per
 * Claude Code session) but means each HTTP session in cloud mode also gets
 * its own counter (because each session calls `createMcpServer()` which
 * instantiates a fresh limiter). For multi-tenant deployments you'd want
 * an external store like Redis instead.
 */
export class RateLimiter {
  private timestamps: number[] = [];
  private limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  /**
   * Returns an error message if the limit is reached, or null if a slot is
   * available. Note: callers must invoke `record()` separately on success —
   * this lets us avoid recording requests that fail before reaching the API.
   */
  check(slots = 1): string | null {
    const now = Date.now();
    // Drop expired timestamps so the array doesn't grow forever.
    this.timestamps = this.timestamps.filter((t) => now - t < ONE_HOUR_MS);
    if (this.timestamps.length + Math.min(slots, this.limit) > this.limit) {
      // The next free slot opens when the oldest timestamp in the window expires.
      const oldestInWindow = this.timestamps[0];
      const msUntilSlot = ONE_HOUR_MS - (now - oldestInWindow);
      const minutesUntil = Math.ceil(msUntilSlot / 60_000);
      return `Rate limit reached (${this.limit}/hour). Try again in ~${minutesUntil} minutes.`;
    }
    return null;
  }

  /** Record `count` slots: one per billed output image, not per request. */
  record(count = 1): void {
    const now = Date.now();
    for (let i = 0; i < Math.max(1, count); i++) this.timestamps.push(now);
  }
}
