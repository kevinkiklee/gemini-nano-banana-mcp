// File/path utilities for image output: filename generation, path validation,
// and collision-safe writes. Pure functions — no I/O except getUniqueFilepath.

import * as path from "node:path";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";

const HOME = homedir();

const MIME_EXT_MAP: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpeg",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
};

/**
 * Convert arbitrary text into a filesystem-safe slug for use in filenames.
 * Strips non-alphanumerics, lowercases, and truncates on a word boundary
 * (the last dash) so we don't slice mid-word when the slug exceeds maxLen.
 */
export function slugify(text: string, maxLen = 50): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLen) return slug;
  const trimmed = slug.slice(0, maxLen);
  // Prefer cutting at the last dash so we end on a complete word.
  const lastDash = trimmed.lastIndexOf("-");
  return lastDash > 0 ? trimmed.slice(0, lastDash) : trimmed;
}

/**
 * Defense-in-depth filename sanitizer for user-supplied filenames.
 * Strips path separators, parent-dir refs, control chars, and leading
 * dots/whitespace (which could create hidden files or confuse shells).
 * Throws on empty / oversized / non-alphanumeric-only names so we fail
 * loudly instead of silently writing to a weird path.
 */
export function sanitizeFilename(name: string): string {
  const sanitized = name
    .replace(/[\x00-\x1f\x7f]/g, "") // strip control chars and DEL first
    .replace(/[/\\]/g, "")           // strip path separators
    .replace(/\.\./g, "")            // block parent-dir traversal
    .replace(/^[.\s]+|[.\s]+$/g, ""); // trim leading dots (hidden files) and whitespace
  if (sanitized.length === 0 || sanitized.length > 200) {
    throw new Error("Filename must be 1-200 characters");
  }
  if (!/[a-zA-Z0-9]/.test(sanitized)) {
    throw new Error("Filename must contain at least one alphanumeric character");
  }
  return sanitized;
}

/**
 * Resolve `~` and `~/...` to an absolute path under $HOME. Falls back to
 * `path.resolve` for everything else so relative paths become absolute too.
 */
export function expandTilde(filepath: string): string {
  if (filepath.startsWith("~/") || filepath === "~") {
    return path.join(HOME, filepath.slice(2));
  }
  return path.resolve(filepath);
}

/**
 * Hard guarantee that we never write outside the user's home directory.
 * Prevents prompt-injected output_dir like `/etc/...` or `/tmp/evil` from
 * landing files in sensitive locations. The `=== HOME` exact-match handles
 * the edge case where the user passes exactly `~` (which would otherwise
 * fail the `startsWith(HOME + path.sep)` check).
 */
export function validateOutputDir(resolvedDir: string): void {
  const normalized = path.resolve(resolvedDir);
  if (normalized !== HOME && !normalized.startsWith(HOME + path.sep)) {
    throw new Error(`Output directory must be within $HOME (${HOME}). Got: ${normalized}`);
  }
}

export function mimeToExtension(mime: string): string {
  return MIME_EXT_MAP[mime] ?? ".png";
}

/**
 * Build an auto filename from a prompt. Pattern: `<slug>-<iso-timestamp>`.
 * Colons in the timestamp are replaced with dashes for cross-platform safety
 * (Windows disallows `:` in filenames), and the millisecond suffix is dropped
 * for readability.
 */
export function generateFilename(prompt: string): string {
  const slug = slugify(prompt, 50);
  const now = new Date();
  const ts = now.toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "");
  return `${slug}-${ts}`;
}

// Cap on collision-resolution attempts. Prevents an unbounded loop if an
// attacker (or a bug) tries to fill a directory with colliding names.
export const MAX_COLLISION_ATTEMPTS = 1000;

async function defaultExists(filepath: string): Promise<boolean> {
  try {
    await fs.access(filepath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find an unused filepath by appending `-1`, `-2`, ... when collisions occur.
 *
 * The `exists` parameter is an injectable predicate defaulting to `fs.access`-
 * based lookup. It exists solely so tests can simulate a "directory is full"
 * scenario without creating 1000 real files (ESM forbids spying on built-in
 * module exports). Production callers never pass it.
 *
 * Note: this is racy by design — between checking and writing, another process
 * could create the same file. The caller writes with `fs.writeFile` (not
 * exclusive), so the last writer wins. Acceptable here because the date-bucket
 * + ISO timestamp + slug already makes collisions vanishingly unlikely; this
 * function only matters when the user passes an explicit `filename`.
 */
export async function getUniqueFilepath(
  dir: string,
  basename: string,
  ext: string,
  exists: (p: string) => Promise<boolean> = defaultExists,
): Promise<string> {
  let candidate = path.join(dir, `${basename}${ext}`);
  let counter = 0;
  while (counter < MAX_COLLISION_ATTEMPTS) {
    if (!(await exists(candidate))) return candidate;
    counter++;
    candidate = path.join(dir, `${basename}-${counter}${ext}`);
  }
  throw new Error(`Too many filename collisions for "${basename}${ext}" in ${dir}`);
}
