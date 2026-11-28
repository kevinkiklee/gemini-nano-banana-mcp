// Antigravity CLI (`agy`) backend. Generates an image through agy's built-in
// `image-generator` subagent, which draws on the operator's Google AI
// subscription quota instead of metered Gemini API billing.
//
// agy's reply text is model output: we read only `conversation_id` from its
// JSON envelope and never surface the `response` field (see CLAUDE.md
// security invariants). The image lands in agy's per-conversation brain dir.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { CallGeminiResult } from "./gemini-types.js";

const IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
};
// The prompt can carry text the caller pulled from untrusted sources, and the
// operator's agy config may auto-approve tools (`toolPermission:
// always-proceed`) and allow-list commands like `node`. `--settings` MERGES
// permission lists, so an empty `allow` does not clear the operator's list:
// only deny rules win. Verified 2026-11-27: without the deny, an allow-listed
// `node -e` ran (stopped only by --sandbox EPERM); with it, agy reports
// "Matches user-configured deny rule", and the image-generator subagent still
// works.
const LOCKED_SETTINGS = JSON.stringify({
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
  permissions: { deny: ["command(*)", "mcp(*)", "read_url(*)", "execute_url(*)"] },
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AgyDeps {
  /** Run agy with `args` in `cwd`; resolve with stdout. */
  run(args: string[], cwd: string, timeoutMs: number): Promise<string>;
  brainDir: string;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export type AgyGenerator = (prompt: string, aspectRatio: string) => Promise<CallGeminiResult>;

/** Locate the agy binary: $AGY_BIN, else the usual install paths. */
export function resolveAgyBin(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.AGY_BIN) return existsSync(env.AGY_BIN) ? env.AGY_BIN : null;
  const candidates = [path.join(os.homedir(), ".local/bin/agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
  return candidates.find((p) => existsSync(p)) ?? null;
}

export function buildAgyPrompt(prompt: string, aspectRatio: string): string {
  return [
    "Use the image-generator subagent to generate exactly one image.",
    `Aspect ratio: ${aspectRatio}.`,
    "Do not use any other tools, do not run commands, and do not copy, move or edit files.",
    `Image description: ${prompt}`,
  ].join("\n");
}

/** Field-by-field read of an envelope JSON.parse rejects (raw control char, or
 *  pretty-printed across lines); scans all of stdout so `status` is never missed. */
function scrapeEnvelope(line: string): { conversation_id?: string; status?: string } | null {
  const id = line.match(/"conversation_id"\s*:\s*"([^"]*)"/)?.[1];
  if (id === undefined) return null;
  return { conversation_id: id, status: line.match(/"status"\s*:\s*"([^"]*)"/)?.[1] };
}

/** Pull the conversation id out of `agy --output-format json` stdout. */
export function parseConversationId(stdout: string): string {
  for (const line of stdout.trim().split("\n").reverse()) {
    let obj: { conversation_id?: unknown; status?: unknown } | null;
    try { obj = JSON.parse(line); } catch { obj = scrapeEnvelope(stdout); }
    if (!obj || typeof obj !== "object") continue;
    if (obj.status !== undefined && obj.status !== "SUCCESS") throw new Error("agy run did not succeed");
    if (typeof obj.conversation_id === "string" && UUID.test(obj.conversation_id)) return obj.conversation_id;
  }
  throw new Error("agy returned no conversation id");
}

/**
 * Wait for the newest image in `dir` to exist with a stable, non-zero size.
 * Print mode can exit before the subagent finishes, so the file is the signal.
 */
export async function waitForImage(dir: string, deadline: number, deps: AgyDeps): Promise<string> {
  let last = { file: "", size: -1 };
  while (deps.now() < deadline) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const images = entries.filter((e) => e.isFile() && IMAGE_MIME[path.extname(e.name).toLowerCase()]);
    const stats = await Promise.all(images.map(async (e) => {
      const p = path.join(dir, e.name);
      return { p, st: await fs.stat(p) };
    }));
    const newest = stats.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)[0];
    if (newest && newest.st.size > 0 && newest.p === last.file && newest.st.size === last.size) return newest.p;
    if (newest) last = { file: newest.p, size: newest.st.size };
    await deps.sleep(1500);
  }
  throw new Error("agy image did not appear before timeout");
}

export function defaultAgyDeps(bin: string): AgyDeps {
  return {
    run: (args, cwd, timeoutMs) => new Promise((resolve, reject) => {
      execFile(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        // agy may exit non-zero yet still print a usable JSON envelope.
        if (stdout && stdout.includes("conversation_id")) resolve(stdout);
        else reject(err ?? new Error("agy produced no output"));
      });
    }),
    brainDir: process.env.AGY_BRAIN_DIR ?? path.join(os.homedir(), ".gemini/antigravity-cli/brain"),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

/** Generate one image via agy. Runs in a throwaway cwd so agy sees no project files. */
export async function callAgy(prompt: string, aspectRatio: string, deps: AgyDeps): Promise<CallGeminiResult> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-img-"));
  try {
    const args = [
      "-p", buildAgyPrompt(prompt, aspectRatio),
      "--settings", LOCKED_SETTINGS, "--sandbox", "--disable-slash-commands",
      "--output-format", "json", "--effort", "low", "--print-timeout", "150s",
    ];
    const stdout = await deps.run(args, cwd, 170_000);
    const id = parseConversationId(stdout);
    const file = await waitForImage(path.join(deps.brainDir, id), deps.now() + 90_000, deps);
    const buffer = await fs.readFile(file);
    const mimeType = IMAGE_MIME[path.extname(file).toLowerCase()] ?? "image/jpeg";
    return { buffer, base64: buffer.toString("base64"), mimeType };
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

export function makeAgyGenerator(bin: string): AgyGenerator {
  const deps = defaultAgyDeps(bin);
  return (prompt, aspectRatio) => callAgy(prompt, aspectRatio, deps);
}
