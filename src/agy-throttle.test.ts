import { describe, it, expect, vi } from "vitest";
import {
  throttleAgy,
  agyThrottleOptionsFromEnv,
  AgyRateLimitError,
  DEFAULT_AGY_RATE_LIMIT_PER_HOUR,
  DEFAULT_AGY_MIN_INTERVAL_MS,
} from "./agy-throttle.js";
import type { CallGeminiResult } from "./gemini-types.js";

const img = (label: string): CallGeminiResult => ({
  buffer: Buffer.from(label),
  base64: Buffer.from(label).toString("base64"),
  mimeType: "image/jpeg",
});

describe("agyThrottleOptionsFromEnv", () => {
  it("returns defaults when env vars are unset or invalid", () => {
    expect(agyThrottleOptionsFromEnv({})).toEqual({
      limitPerHour: DEFAULT_AGY_RATE_LIMIT_PER_HOUR,
      minIntervalMs: DEFAULT_AGY_MIN_INTERVAL_MS,
    });
    expect(agyThrottleOptionsFromEnv({ AGY_RATE_LIMIT_PER_HOUR: "0", AGY_MIN_INTERVAL_MS: "-1" })).toEqual({
      limitPerHour: DEFAULT_AGY_RATE_LIMIT_PER_HOUR,
      minIntervalMs: DEFAULT_AGY_MIN_INTERVAL_MS,
    });
    expect(agyThrottleOptionsFromEnv({ AGY_RATE_LIMIT_PER_HOUR: "abc", AGY_MIN_INTERVAL_MS: "xyz" })).toEqual({
      limitPerHour: DEFAULT_AGY_RATE_LIMIT_PER_HOUR,
      minIntervalMs: DEFAULT_AGY_MIN_INTERVAL_MS,
    });
  });

  it("parses valid positive limits and zero minIntervalMs", () => {
    expect(agyThrottleOptionsFromEnv({ AGY_RATE_LIMIT_PER_HOUR: "6", AGY_MIN_INTERVAL_MS: "0" })).toEqual({
      limitPerHour: 6,
      minIntervalMs: 0,
    });
    expect(agyThrottleOptionsFromEnv({ AGY_RATE_LIMIT_PER_HOUR: "12", AGY_MIN_INTERVAL_MS: "2500" })).toEqual({
      limitPerHour: 12,
      minIntervalMs: 2500,
    });
  });
});

describe("throttleAgy", () => {
  it("serializes concurrent calls in FIFO order", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const resolvers: Array<() => void> = [];

    const gen = vi.fn(async (prompt: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${prompt}`);
      await new Promise<void>((r) => resolvers.push(r));
      order.push(`end:${prompt}`);
      active--;
      return img(prompt);
    });

    const throttled = throttleAgy(gen, { limitPerHour: 10, minIntervalMs: 0 });
    const p1 = throttled("first", "1:1");
    const p2 = throttled("second", "16:9");
    const p3 = throttled("third", "4:3");

    // Only the first call should have started.
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    expect(order).toEqual(["start:first"]);

    resolvers[0]();
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(order).toEqual(["start:first", "end:first", "start:second"]);

    resolvers[1]();
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));
    resolvers[2]();

    const results = await Promise.all([p1, p2, p3]);
    expect(maxActive).toBe(1);
    expect(results.map((r) => r.buffer.toString())).toEqual(["first", "second", "third"]);
  });

  it("enforces minIntervalMs spacing after a call finishes", async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    const gen = vi.fn(async (prompt: string) => {
      clock += 30_000; // simulate 30s agy run
      return img(prompt);
    });

    const throttled = throttleAgy(gen, {
      limitPerHour: 10,
      minIntervalMs: 5_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    await throttled("one", "1:1");
    // Immediately queue another: must wait the full 5s gap.
    await throttled("two", "1:1");
    // Advance clock past the gap before third call: no sleep needed.
    clock += 10_000;
    await throttled("three", "1:1");

    expect(sleeps).toEqual([5_000]);
    expect(gen).toHaveBeenCalledTimes(3);
  });

  it("enforces the hourly cap inside the queue and resets after 1 hour", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const gen = vi.fn(async (prompt: string) => {
      clock += 1_000;
      return img(prompt);
    });

    const throttled = throttleAgy(gen, {
      limitPerHour: 2,
      minIntervalMs: 5_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    // Fire 3 concurrently; only 2 may run, 3rd rejects without sleeping.
    const settled = await Promise.allSettled([
      throttled("a", "1:1"),
      throttled("b", "1:1"),
      throttled("c", "1:1"),
    ]);

    expect(settled[0].status).toBe("fulfilled");
    expect(settled[1].status).toBe("fulfilled");
    expect(settled[2].status).toBe("rejected");
    if (settled[2].status === "rejected") {
      expect(settled[2].reason).toBeInstanceOf(AgyRateLimitError);
      expect(settled[2].reason.message).toMatch(/^agy rate limit reached \(2\/hour\)\. Try again in ~\d+ minutes\.$/);
    }
    expect(gen).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([5_000]); // only between a and b, not before rejected c

    // Advance past the 1-hour window -> slot reopens.
    clock += 60 * 60 * 1000;
    const res = await throttled("d", "1:1");
    expect(res.buffer.toString()).toBe("d");
    expect(gen).toHaveBeenCalledTimes(3);
  });

  it("counts failed calls toward the hourly limit without poisoning later queued calls", async () => {
    let clock = 0;
    const gen = vi.fn(async (prompt: string) => {
      if (prompt === "bad") throw new Error("agy boom");
      return img(prompt);
    });

    const throttled = throttleAgy(gen, {
      limitPerHour: 2,
      minIntervalMs: 0,
      now: () => clock,
    });

    const [r1, r2, r3] = await Promise.allSettled([
      throttled("bad", "1:1"),
      throttled("ok", "1:1"),
      throttled("over", "1:1"),
    ]);

    expect(r1.status).toBe("rejected");
    if (r1.status === "rejected") expect(r1.reason.message).toBe("agy boom");
    expect(r2.status).toBe("fulfilled");
    expect(r3.status).toBe("rejected");
    if (r3.status === "rejected") expect(r3.reason).toBeInstanceOf(AgyRateLimitError);
    expect(gen).toHaveBeenCalledTimes(2);
  });

  it("works with default real clock and sleep", async () => {
    const gen = vi.fn(async (p: string) => img(p));
    const throttled = throttleAgy(gen, { minIntervalMs: 1 });
    await throttled("one", "1:1");
    await throttled("two", "1:1");
    expect(gen).toHaveBeenCalledTimes(2);
  });

  it("falls back to safe defaults when direct options are omitted or invalid", async () => {
    const gen = vi.fn(async (p: string) => img(p));
    const withDefaults = throttleAgy(gen);
    expect((await withDefaults("first", "1:1")).buffer.toString()).toBe("first");

    let clock = 0;
    const sleeps: number[] = [];
    const withBadOpts = throttleAgy(gen, {
      limitPerHour: 0,
      minIntervalMs: -10,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await withBadOpts("a", "1:1");
    await withBadOpts("b", "1:1");
    // Falls back to DEFAULT_AGY_RATE_LIMIT_PER_HOUR (30) and DEFAULT_AGY_MIN_INTERVAL_MS (5000).
    expect(sleeps).toEqual([DEFAULT_AGY_MIN_INTERVAL_MS]);
  });

  it("ignores a store.write failure when recording lastFinishedAt", async () => {
    let writes = 0;
    const store = {
      withLock: <T>(fn: () => Promise<T>) => fn(),
      read: async () => ({ timestamps: [], lastFinishedAt: null }),
      write: async () => {
        writes++;
        if (writes === 2) throw new Error("disk full");
      },
    };
    const throttled = throttleAgy(async (p) => img(p), { store, minIntervalMs: 0 });
    expect((await throttled("ok", "1:1")).buffer.toString()).toBe("ok");
  });
});
