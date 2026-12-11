// Serial queue + sliding-window hourly rate limiter for the Antigravity CLI
// (`agy`) backend. Prevents concurrent subprocess bursts and caps hourly calls.
// Uses an injected store (`createFileStore` in production for cross-process
// coordination across Claude Code sessions, `createMemoryStore` by default).

import type { AgyGenerator } from "./agy.js";
import { createMemoryStore, type AgyThrottleStore } from "./agy-lock.js";

const ONE_HOUR_MS = 60 * 60 * 1000;

export const DEFAULT_AGY_RATE_LIMIT_PER_HOUR = 30;
export const DEFAULT_AGY_MIN_INTERVAL_MS = 5_000;

export class AgyRateLimitError extends Error {
  constructor(limit: number, minutesUntil: number) {
    super(`agy rate limit reached (${limit}/hour). Try again in ~${minutesUntil} minutes.`);
    this.name = "AgyRateLimitError";
  }
}

export interface AgyThrottleOptions {
  /** Max `agy` invocations per rolling 1-hour window. */
  limitPerHour?: number;
  /** Minimum delay after a finished `agy` call before starting the next one. */
  minIntervalMs?: number;
  /** Backing lock + state store (file-backed across processes, or in-memory). */
  store?: AgyThrottleStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Parse agy throttle settings from env, falling back to safe defaults. */
export function agyThrottleOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { limitPerHour: number; minIntervalMs: number } {
  const rawLimit = parseInt(env.AGY_RATE_LIMIT_PER_HOUR ?? "", 10);
  const limitPerHour = Number.isNaN(rawLimit) || rawLimit <= 0
    ? DEFAULT_AGY_RATE_LIMIT_PER_HOUR
    : rawLimit;

  const rawInterval = parseInt(env.AGY_MIN_INTERVAL_MS ?? "", 10);
  const minIntervalMs = Number.isNaN(rawInterval) || rawInterval < 0
    ? DEFAULT_AGY_MIN_INTERVAL_MS
    : rawInterval;

  return { limitPerHour, minIntervalMs };
}

/**
 * Wrap an `AgyGenerator` with a strict FIFO serial queue, post-call spacing,
 * and a rolling 1-hour attempt cap.
 *
 * The rate-limit check and persistence run inside `store.withLock` so
 * concurrent callers (same process or across processes) cannot race past the
 * cap. Slots are persisted before invoking `gen` because even a failed or
 * killed `agy` subprocess hits Google's backend.
 */
export function throttleAgy(gen: AgyGenerator, opts: AgyThrottleOptions = {}): AgyGenerator {
  const limitPerHour = opts.limitPerHour !== undefined && Number.isFinite(opts.limitPerHour) && opts.limitPerHour > 0
    ? Math.floor(opts.limitPerHour)
    : DEFAULT_AGY_RATE_LIMIT_PER_HOUR;
  const minIntervalMs = opts.minIntervalMs !== undefined && Number.isFinite(opts.minIntervalMs) && opts.minIntervalMs >= 0
    ? opts.minIntervalMs
    : DEFAULT_AGY_MIN_INTERVAL_MS;
  const store = opts.store ?? createMemoryStore();
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let tail: Promise<void> = Promise.resolve();
  const prune = (list: number[], t: number): number[] => list.filter((ts) => t - ts < ONE_HOUR_MS);

  return (prompt, aspectRatio) => {
    const task = () => store.withLock(async () => {
      const start = now();
      const state = await store.read();
      state.timestamps = prune(state.timestamps, start);
      if (state.timestamps.length >= limitPerHour) {
        const msUntil = ONE_HOUR_MS - (start - state.timestamps[0]);
        const minutesUntil = Math.max(1, Math.ceil(msUntil / 60_000));
        throw new AgyRateLimitError(limitPerHour, minutesUntil);
      }

      if (state.lastFinishedAt !== null && minIntervalMs > 0) {
        const waitMs = minIntervalMs - (start - state.lastFinishedAt);
        if (waitMs > 0) await sleep(waitMs);
      }

      const invokeAt = now();
      state.timestamps = prune(state.timestamps, invokeAt);
      state.timestamps.push(invokeAt);
      await store.write(state);
      try {
        return await gen(prompt, aspectRatio);
      } finally {
        state.lastFinishedAt = now();
        try { await store.write(state); } catch { /* best-effort post-run timestamp */ }
      }
    });

    const run = tail.then(task, task);
    // Swallow rejections on the queue tail so one failure never poisons later calls.
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}
