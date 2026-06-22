// Pure handler for the `edit_image` tool. Validates the input image, reads it
// from disk, sends it to Gemini with the editing prompt, and saves the result.

import * as path from "node:path";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { scanForSecrets, RateLimiter } from "../../security.js";
import {
  expandTilde, validateOutputDir, sanitizeFilename,
  generateFilename, mimeToExtension, getUniqueFilepath,
} from "../../utils.js";
import { MODEL_MAP, type GeminiClient } from "../../gemini.js";
import { callGeminiEdit } from "../../gemini-edit.js";
import { detectMimeType, getImageDimensions, dimensionsToSizeKey } from "../../image-meta.js";
import { safeErrorMessage } from "../../sanitize.js";
import { log } from "../server.js";
import type { EditImageParams, ToolResult } from "../server.js";

export type { EditImageParams } from "../server.js";

const HOME = homedir();
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB

const errorResult = (text: string): ToolResult => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

/**
 * Validate that image_path resolves within $HOME and points to a readable file.
 */
function validateImagePath(imagePath: string): string {
  const resolved = path.resolve(expandTilde(imagePath));
  if (resolved !== HOME && !resolved.startsWith(HOME + path.sep)) {
    throw new Error(`Image path must be within $HOME (${HOME}). Got: ${resolved}`);
  }
  return resolved;
}

export async function handleEditImage(
  params: EditImageParams,
  rateLimiter: RateLimiter,
  getGeminiClient: () => GeminiClient,
): Promise<ToolResult> {
  try {
    const { image_path, prompt, model, size, output_dir, filename } = params;

    const secretReason = scanForSecrets(prompt);
    if (secretReason) {
      log("warn", `Prompt blocked: ${secretReason}`);
      return errorResult(`Prompt blocked for safety: ${secretReason}. Please rewrite without sensitive data.`);
    }

    const rateLimitMsg = rateLimiter.check();
    if (rateLimitMsg) {
      log("warn", "Rate limit hit");
      return errorResult(rateLimitMsg);
    }

    // Validate and read input image
    const resolvedImage = validateImagePath(image_path);
    const stat = await fs.stat(resolvedImage);
    if (!stat.isFile()) {
      return errorResult(`Image path is not a file: ${resolvedImage}`);
    }
    if (stat.size > MAX_FILE_SIZE) {
      return errorResult(`Image file exceeds 20 MB limit (${(stat.size / 1024 / 1024).toFixed(1)} MB).`);
    }

    const imageBuffer = await fs.readFile(resolvedImage);
    const mimeType = detectMimeType(imageBuffer);
    if (!mimeType) {
      return errorResult("Unsupported image format. Use JPEG, PNG, or WebP.");
    }

    // Determine output size
    let imageSize = size;
    if (!imageSize) {
      const dims = getImageDimensions(imageBuffer);
      imageSize = dims ? dimensionsToSizeKey(dims) : "1K";
    }

    // Resolve output directory
    const resolvedDir = expandTilde(output_dir);
    validateOutputDir(resolvedDir);

    const now = new Date();
    const dateDir = path.join(
      resolvedDir,
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
    );
    await fs.mkdir(dateDir, { recursive: true, mode: 0o700 });

    const baseName = filename ? sanitizeFilename(filename) : generateFilename(prompt);
    const modelId = MODEL_MAP[model];
    log("info", `Editing image: model=${model} (${modelId}), size=${imageSize}, input=${resolvedImage}`);

    const base64Data = imageBuffer.toString("base64");
    const { buffer, base64: outBase64, mimeType: outMime } = await callGeminiEdit(
      { base64Data, mimeType, prompt },
      { modelId, imageSize },
      getGeminiClient(),
      log,
    );

    rateLimiter.record();

    const ext = mimeToExtension(outMime);
    const outputPath = await getUniqueFilepath(dateDir, baseName, ext);
    await fs.writeFile(outputPath, buffer, { mode: 0o600 });
    log("info", `Edited image saved: ${outputPath}`);

    return {
      content: [
        { type: "text", text: `Edited image saved to: ${outputPath}` },
        { type: "image", data: outBase64, mimeType: outMime },
      ],
    };
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log("error", `Edit failed: ${raw}`);
    return errorResult(`Image editing failed: ${safeErrorMessage(raw, log)}`);
  }
}
