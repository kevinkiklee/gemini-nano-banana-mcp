// gemini-nano-banana MCP server — image generation via Google Gemini
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";

const HOME = homedir();

export const DEFAULT_OUTPUT_DIR = path.join(HOME, "generated-images");

const MIME_EXT_MAP: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpeg",
  "image/webp": ".webp",
};

export function slugify(text: string, maxLen = 50): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLen) return slug;
  const trimmed = slug.slice(0, maxLen);
  const lastDash = trimmed.lastIndexOf("-");
  return lastDash > 0 ? trimmed.slice(0, lastDash) : trimmed;
}

export function sanitizeFilename(name: string): string {
  const sanitized = name
    .replace(/[/\\]/g, "")
    .replace(/\.\./g, "")
    .replace(/\0/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (sanitized.length === 0 || sanitized.length > 200) {
    throw new Error("Filename must be 1-200 characters");
  }
  if (!/[a-zA-Z0-9]/.test(sanitized)) {
    throw new Error("Filename must contain at least one alphanumeric character");
  }
  return sanitized;
}

export function expandTilde(filepath: string): string {
  if (filepath.startsWith("~/") || filepath === "~") {
    return path.join(HOME, filepath.slice(2));
  }
  return path.resolve(filepath);
}

export function validateOutputDir(resolvedDir: string): void {
  const normalized = path.resolve(resolvedDir);
  if (!normalized.startsWith(HOME)) {
    throw new Error(`Output directory must be within $HOME (${HOME}). Got: ${normalized}`);
  }
}

export function mimeToExtension(mime: string): string {
  return MIME_EXT_MAP[mime] ?? ".png";
}

export function generateFilename(prompt: string): string {
  const slug = slugify(prompt, 50);
  const now = new Date();
  const ts = now.toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "");
  return `${slug}-${ts}`;
}

export async function getUniqueFilepath(dir: string, basename: string, ext: string): Promise<string> {
  let candidate = path.join(dir, `${basename}${ext}`);
  let counter = 0;
  while (true) {
    try {
      await fs.access(candidate);
      counter++;
      candidate = path.join(dir, `${basename}-${counter}${ext}`);
    } catch {
      return candidate;
    }
  }
}
