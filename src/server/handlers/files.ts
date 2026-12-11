// File plumbing shared by the image tool handlers: reading a validated input
// image, the dated output folder, saving every returned image, and building
// the tool result (inline preview only when the client can take it).

import * as path from "node:path";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { expandTilde, validateOutputDir, mimeToExtension, getUniqueFilepath } from "../../utils.js";
import { detectMimeType, getImageDimensions } from "../../image-meta.js";
import type { CallGeminiResult } from "../../gemini.js";
import type { RateLimiter } from "../../security.js";
import type { ToolResult } from "../server.js";

const HOME = homedir();
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB

/** Claude rejects images over 5 MB or 8000 px a side; bigger ones are saved but not shown inline. */
export const MAX_INLINE_BYTES = 5 * 1024 * 1024;
export const MAX_INLINE_DIM = 8000;

export interface InputImageFile {
  resolved: string;
  buffer: Buffer;
  mimeType: string;
}

/** Resolve within $HOME, check it's a file ≤ 20 MB in JPEG/PNG/WebP, and read it. */
export async function readInputImage(imagePath: string): Promise<InputImageFile> {
  const resolved = path.resolve(expandTilde(imagePath));
  if (resolved !== HOME && !resolved.startsWith(HOME + path.sep)) {
    throw new Error(`Image path must be within $HOME (${HOME}). Got: ${resolved}`);
  }
  const stat = await fs.stat(resolved);
  if (!stat.isFile()) throw new Error(`Image path is not a file: ${resolved}`);
  if (stat.size > MAX_FILE_SIZE) {
    throw new Error(`Image file exceeds 20 MB limit (${(stat.size / 1024 / 1024).toFixed(1)} MB).`);
  }
  const buffer = await fs.readFile(resolved);
  const mimeType = detectMimeType(buffer);
  if (!mimeType) throw new Error("Unsupported image format. Use JPEG, PNG, or WebP.");
  return { resolved, buffer, mimeType };
}

/** `<output_dir>/YYYY/MM/DD`, created 0700. */
export async function makeDateDir(outputDir: string): Promise<string> {
  const resolvedDir = expandTilde(outputDir);
  validateOutputDir(resolvedDir);
  const now = new Date();
  const dateDir = path.join(
    resolvedDir,
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  );
  await fs.mkdir(dateDir, { recursive: true, mode: 0o700 });
  return dateDir;
}

/** Save the primary image and any extras (SVG, layers); returns paths, primary first. */
export async function saveImages(dateDir: string, baseName: string, result: CallGeminiResult): Promise<string[]> {
  const paths: string[] = [];
  const all = [result, ...(result.extras ?? [])];
  for (const [i, img] of all.entries()) {
    const name = i === 0 ? baseName : `${baseName}-${i + 1}`;
    const outputPath = await getUniqueFilepath(dateDir, name, mimeToExtension(img.mimeType));
    await fs.writeFile(outputPath, img.buffer, { mode: 0o600 });
    paths.push(outputPath);
  }
  return paths;
}

/**
 * Billed output images: every raster image (layers, cutouts). An SVG beside its
 * PNG preview isn't counted again, but a successful call always bills at least one.
 */
export function billedImages(result: CallGeminiResult): number {
  return Math.max(1, [result, ...(result.extras ?? [])].filter((i) => i.mimeType !== "image/svg+xml").length);
}

/**
 * Run a paid API call under the spend limiter: reserve `maxSlots` atomically
 * (throws the allowlisted "Rate limit reached" message if they don't fit),
 * then settle to the billed image count. A failed call gives its slots back,
 * except a local timeout: Google may still finish and bill it.
 */
export async function withSpend<T extends CallGeminiResult>(
  limiter: RateLimiter,
  maxSlots: number,
  call: () => Promise<T>,
): Promise<T> {
  const r = limiter.reserve(maxSlots);
  if (typeof r === "string") throw new Error(r);
  let result: T;
  try {
    result = await call();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Gemini API timeout")) r.settle(maxSlots);
    else r.release();
    throw err;
  }
  r.settle(billedImages(result));
  return result;
}

function canInline(result: CallGeminiResult): boolean {
  if (result.mimeType === "image/svg+xml" || result.buffer.length > MAX_INLINE_BYTES) return false;
  const dims = getImageDimensions(result.buffer);
  return !dims || Math.max(dims.width, dims.height) <= MAX_INLINE_DIM;
}

/** Tool result: "<verb> to: <path>" lines, then the primary image inline when it fits. */
export function imageResult(verb: string, paths: string[], result: CallGeminiResult, suffix = ""): ToolResult {
  const [first, ...rest] = paths;
  const lines = [`${verb} to: ${first}${suffix}`];
  if (rest.length > 0) lines.push(`Also saved: ${rest.join(", ")}`);
  const inline = canInline(result);
  if (!inline) lines.push("Too large to show inline; open the file.");
  return {
    content: [
      { type: "text", text: lines.join("\n") },
      ...(inline ? [{ type: "image" as const, data: result.base64, mimeType: result.mimeType }] : []),
    ],
  };
}
