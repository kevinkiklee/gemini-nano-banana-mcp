// Cross-process lockfile + atomic JSON state store for `agy` throttling.
// Lets multiple Claude Code stdio MCP processes share one serial queue,
// post-call pause, and rolling hourly cap on disk.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_STALE_LOCK_MS = 5 * 60 * 1000;
export const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_POLL_MS = 250;
const CORRUPT_GRACE_MS = 5_000;

export interface AgyThrottleState {
  timestamps: number[];
  lastFinishedAt: number | null;
}

export interface AgyThrottleStore {
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  read(): Promise<AgyThrottleState>;
  write(state: AgyThrottleState): Promise<void>;
}

export interface FileStoreOptions {
  staleLockMs?: number;
  lockTimeoutMs?: number;
  pollMs?: number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Resolve the on-disk state directory: $AGY_STATE_DIR or ~/.cache/gemini-nano-banana-mcp. */
export function resolveAgyStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGY_STATE_DIR?.trim() || path.join(os.homedir(), ".cache", "gemini-nano-banana-mcp");
}

/** Check whether a local PID exists without signaling it. */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** In-memory store (default for unit tests when no state directory is passed). */
export function createMemoryStore(): AgyThrottleStore {
  let state: AgyThrottleState = { timestamps: [], lastFinishedAt: null };
  return {
    withLock: (fn) => fn(),
    read: async () => ({ timestamps: [...state.timestamps], lastFinishedAt: state.lastFinishedAt }),
    write: async (next) => { state = { timestamps: [...next.timestamps], lastFinishedAt: next.lastFinishedAt }; },
  };
}

interface LockMeta { pid?: unknown; createdAt?: unknown; token?: unknown }

async function isLockStale(
  lockPath: string, nowMs: number, staleLockMs: number, isPidAlive: (pid: number) => boolean,
): Promise<boolean> {
  let raw: string;
  try { raw = await fs.readFile(lockPath, "utf8"); } catch { return false; }
  try {
    const meta = JSON.parse(raw) as LockMeta;
    const pid = typeof meta.pid === "number" ? meta.pid : -1;
    const createdAt = typeof meta.createdAt === "number" ? meta.createdAt : 0;
    return !isPidAlive(pid) || nowMs - createdAt > staleLockMs;
  } catch {
    // Unparseable lockfile: wait a brief grace window in case a creator is still writing.
    try {
      const st = await fs.stat(lockPath);
      return nowMs - st.mtimeMs > CORRUPT_GRACE_MS;
    } catch { return false; }
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    const meta = JSON.parse(await fs.readFile(lockPath, "utf8")) as LockMeta;
    if (meta.token === token) await fs.unlink(lockPath);
  } catch { /* Already removed or replaced after stale eviction. */ }
}

/** File-backed cross-process lock + atomic JSON state store in `stateDir`. */
export function createFileStore(stateDir: string, opts: FileStoreOptions = {}): AgyThrottleStore {
  const staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const pid = opts.pid ?? process.pid;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const lockPath = path.join(stateDir, "agy.lock");
  const statePath = path.join(stateDir, "agy-state.json");

  const acquire = async (): Promise<string> => {
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    const token = randomUUID();
    const deadline = now() + lockTimeoutMs;
    while (true) {
      try {
        const fh = await fs.open(lockPath, "wx", 0o600);
        try { await fh.writeFile(JSON.stringify({ pid, createdAt: now(), token })); }
        finally { await fh.close(); }
        return token;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
        if (await isLockStale(lockPath, now(), staleLockMs, isPidAlive)) {
          try { await fs.unlink(lockPath); } catch { /* raced with another remover */ }
          continue;
        }
        if (now() >= deadline) throw new Error("agy lock timeout");
        await sleep(pollMs);
      }
    }
  };

  return {
    async withLock<T>(fn: () => Promise<T>): Promise<T> {
      const token = await acquire();
      try { return await fn(); } finally { await releaseLock(lockPath, token); }
    },
    async read(): Promise<AgyThrottleState> {
      try {
        const p = JSON.parse(await fs.readFile(statePath, "utf8")) as Partial<AgyThrottleState>;
        const timestamps = Array.isArray(p.timestamps)
          ? p.timestamps.filter((t): t is number => typeof t === "number" && Number.isFinite(t)) : [];
        const lastFinishedAt = typeof p.lastFinishedAt === "number" && Number.isFinite(p.lastFinishedAt)
          ? p.lastFinishedAt : null;
        return { timestamps, lastFinishedAt };
      } catch { return { timestamps: [], lastFinishedAt: null }; }
    },
    async write(state: AgyThrottleState): Promise<void> {
      await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${statePath}.${pid}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
      await fs.rename(tmp, statePath);
    },
  };
}
