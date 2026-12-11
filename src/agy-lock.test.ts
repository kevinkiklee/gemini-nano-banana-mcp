import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createFileStore,
  defaultIsPidAlive,
  resolveAgyStateDir,
} from "./agy-lock.js";
import { throttleAgy, AgyRateLimitError } from "./agy-throttle.js";
import type { CallGeminiResult } from "./gemini-types.js";

const img = (label: string): CallGeminiResult => ({
  buffer: Buffer.from(label),
  base64: Buffer.from(label).toString("base64"),
  mimeType: "image/jpeg",
});

let stateDir: string;
beforeEach(() => { stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-lock-test-")); });
afterEach(() => { fs.rmSync(stateDir, { recursive: true, force: true }); });

describe("resolveAgyStateDir / defaultIsPidAlive", () => {
  it("uses AGY_STATE_DIR when set, else ~/.cache/gemini-nano-banana-mcp", () => {
    expect(resolveAgyStateDir({ AGY_STATE_DIR: " /tmp/custom-agy " })).toBe("/tmp/custom-agy");
    expect(resolveAgyStateDir({})).toBe(path.join(os.homedir(), ".cache", "gemini-nano-banana-mcp"));
  });

  it("checks live vs dead/invalid PIDs", () => {
    expect(defaultIsPidAlive(process.pid)).toBe(true);
    expect(defaultIsPidAlive(0)).toBe(false);
    expect(defaultIsPidAlive(-1)).toBe(false);
    expect(defaultIsPidAlive(1.5)).toBe(false);
    // Non-existent high PID (ESRCH -> false)
    expect(defaultIsPidAlive(999_999_999)).toBe(false);
  });
});

describe("createFileStore — locking and stale recovery", () => {
  it("acquires, writes atomic state, and removes the lock on release", async () => {
    const store = createFileStore(stateDir, { pollMs: 5 });
    const lockPath = path.join(stateDir, "agy.lock");

    await store.withLock(async () => {
      expect(fs.existsSync(lockPath)).toBe(true);
      await store.write({ timestamps: [100, 200], lastFinishedAt: 250 });
    });

    expect(fs.existsSync(lockPath)).toBe(false);
    expect(await store.read()).toEqual({ timestamps: [100, 200], lastFinishedAt: 250 });
  });

  it("recovers a stale lock left by a dead PID", async () => {
    const lockPath = path.join(stateDir, "agy.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 424242, createdAt: Date.now(), token: "dead" }));

    const store = createFileStore(stateDir, { isPidAlive: (p) => p !== 424242, pollMs: 5 });
    const res = await store.withLock(async () => "recovered");
    expect(res).toBe("recovered");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("evicts a lock older than staleLockMs even when PID is alive", async () => {
    const lockPath = path.join(stateDir, "agy.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: 1_000, token: "old" }));

    const store = createFileStore(stateDir, {
      isPidAlive: () => true,
      staleLockMs: 60_000,
      now: () => 100_000,
      pollMs: 5,
    });
    expect(await store.withLock(async () => "evicted")).toBe("evicted");
  });

  it("evicts a corrupt lockfile once past the write grace window", async () => {
    const lockPath = path.join(stateDir, "agy.lock");
    fs.writeFileSync(lockPath, "{partial");
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, old, old);

    const store = createFileStore(stateDir, { pollMs: 5 });
    expect(await store.withLock(async () => "cleaned")).toBe("cleaned");
  });

  it("does not delete a replacement lock if our lock was evicted while running", async () => {
    const lockPath = path.join(stateDir, "agy.lock");
    const store = createFileStore(stateDir, { pollMs: 5 });
    await store.withLock(async () => {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "other-holder" }));
    });
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).token).toBe("other-holder");
  });

  it("times out when a live process holds the lock past lockTimeoutMs", async () => {
    const lockPath = path.join(stateDir, "agy.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: 1_000, token: "held" }));

    let clock = 1_000;
    const store = createFileStore(stateDir, {
      isPidAlive: () => true,
      staleLockMs: 60_000,
      lockTimeoutMs: 500,
      pollMs: 200,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });

    await expect(store.withLock(async () => "never")).rejects.toThrow("agy lock timeout");
  });

  it("returns empty state on corrupt or partial agy-state.json", async () => {
    const statePath = path.join(stateDir, "agy-state.json");
    const store = createFileStore(stateDir);
    fs.writeFileSync(statePath, "not json");
    expect(await store.read()).toEqual({ timestamps: [], lastFinishedAt: null });

    fs.writeFileSync(statePath, JSON.stringify({ timestamps: [1, "bad", null], lastFinishedAt: "bad" }));
    expect(await store.read()).toEqual({ timestamps: [1], lastFinishedAt: null });

    fs.writeFileSync(statePath, JSON.stringify({}));
    expect(await store.read()).toEqual({ timestamps: [], lastFinishedAt: null });
  });

  it("propagates unexpected filesystem errors on lock creation", async () => {
    // Point stateDir at a regular file so mkdir/open fails with EEXIST/ENOTDIR, not lock EEXIST.
    const notADir = path.join(stateDir, "file");
    fs.writeFileSync(notADir, "x");
    const store = createFileStore(notADir);
    await expect(store.withLock(async () => "x")).rejects.toThrow();
  });
});

describe("cross-process coordination via shared file store", () => {
  it("serializes two independent throttleAgy instances and shares their hourly cap", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const makeGen = (who: string) => vi.fn(async (prompt: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${who}:${prompt}`);
      await new Promise((r) => setTimeout(r, 25));
      order.push(`end:${who}:${prompt}`);
      active--;
      return img(`${who}:${prompt}`);
    });

    // Two separate throttle instances + stores (simulating two Claude Code MCP processes).
    const procA = throttleAgy(makeGen("A"), {
      limitPerHour: 2,
      minIntervalMs: 10,
      store: createFileStore(stateDir, { pid: process.pid, pollMs: 5 }),
    });
    const procB = throttleAgy(makeGen("B"), {
      limitPerHour: 2,
      minIntervalMs: 10,
      store: createFileStore(stateDir, { pid: process.pid, pollMs: 5 }),
    });

    const settled = await Promise.allSettled([
      procA("1", "1:1"),
      procB("2", "1:1"),
      procA("3", "1:1"),
    ]);

    expect(maxActive).toBe(1);
    const ok = settled.filter((s) => s.status === "fulfilled");
    const err = settled.filter((s) => s.status === "rejected");
    expect(ok).toHaveLength(2);
    expect(err).toHaveLength(1);
    if (err[0].status === "rejected") {
      expect(err[0].reason).toBeInstanceOf(AgyRateLimitError);
    }
    // Every started call must finish before the next starts.
    expect(order[0].startsWith("start:")).toBe(true);
    expect(order[1].startsWith("end:")).toBe(true);
    expect(order[2].startsWith("start:")).toBe(true);
    expect(order[3].startsWith("end:")).toBe(true);
  });
});
