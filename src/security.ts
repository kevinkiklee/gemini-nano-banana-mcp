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
   * Returns an error message if `slots` more would pass the limit, or null if
   * they fit. Read-only: handlers use `reserve()`, which checks and takes the
   * slots in one synchronous step.
   */
  check(slots = 1): string | null {
    const now = Date.now();
    // Drop expired timestamps so the array doesn't grow forever.
    this.timestamps = this.timestamps.filter((t) => now - t < ONE_HOUR_MS);
    if (slots > this.limit) {
      return `Rate limit reached: this call can bill up to ${slots} images, more than the ` +
        `${this.limit}/hour limit (RATE_LIMIT_PER_HOUR).`;
    }
    const excess = this.timestamps.length + slots - this.limit;
    if (excess > 0) {
      // Enough slots free up when the excess-th oldest timestamp expires.
      const freesAt = this.timestamps[excess - 1] + ONE_HOUR_MS;
      const minutesUntil = Math.max(1, Math.ceil((freesAt - now) / 60_000));
      return `Rate limit reached (${this.limit}/hour). Try again in ~${minutesUntil} minutes.`;
    }
    return null;
  }

  /** Record `count` slots: one per billed output image, not per request. */
  record(count = 1): void {
    const now = Date.now();
    for (let i = 0; i < Math.max(1, count); i++) this.timestamps.push(now);
  }

  /**
   * Check and take `slots` in one synchronous step, so concurrent calls can't
   * both pass the check before either records. Returns an error message, or a
   * reservation to `settle(actual)` once the API has billed, or `release()`
   * if the call failed (Google billed nothing).
   */
  reserve(slots = 1): string | Reservation {
    const err = this.check(slots);
    if (err) return err;
    const at = Date.now();
    for (let i = 0; i < slots; i++) this.timestamps.push(at);
    let open = true;
    const drop = (n: number) => {
      for (let i = 0; i < n; i++) {
        const idx = this.timestamps.lastIndexOf(at);
        if (idx >= 0) this.timestamps.splice(idx, 1);
      }
    };
    return {
      settle: (actual: number) => {
        if (!open) return;
        open = false;
        if (actual < slots) drop(slots - actual);
        else for (let i = slots; i < actual; i++) this.timestamps.push(at);
      },
      release: () => {
        if (!open) return;
        open = false;
        drop(slots);
      },
    };
  }
}

export interface Reservation {
  /** Keep exactly `actual` slots (the billed image count). */
  settle(actual: number): void;
  /** Give every slot back: the call failed before Google billed anything. */
  release(): void;
}
