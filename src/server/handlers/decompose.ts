// Pure handler for the `decompose_image` tool: split an image into layers or
// object cutouts, or derive a depth, normal or segmentation map (Nano Banana 3).

import * as path from "node:path";
import { scanForSecrets, RateLimiter } from "../../security.js";
import { sanitizeFilename } from "../../utils.js";
import type { GeminiClient } from "../../gemini.js";
import { callGeminiDecompose, maxDecomposeOutputs } from "../../gemini-decompose.js";
import { safeErrorMessage } from "../../sanitize.js";
import { log } from "../server.js";
import type { DecomposeImageParams, ToolResult } from "../server.js";
import { readInputImage, makeDateDir, saveImages, imageResult, withSpend } from "./files.js";

const errorResult = (text: string): ToolResult => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

const VERB: Record<DecomposeImageParams["mode"], string> = {
  layers: "Layers saved (background first, then back to front)",
  objects: "Cutouts saved",
  depth: "Depth map saved",
  normals: "Normal map saved",
  segmentation: "Segmentation map saved",
};

export async function handleDecomposeImage(
  params: DecomposeImageParams,
  rateLimiter: RateLimiter,
  getGeminiClient: () => GeminiClient,
): Promise<ToolResult> {
  try {
    const { image_path, mode, subjects, size, thinking, output_dir, filename } = params;

    const secretReason = subjects ? scanForSecrets(subjects) : null;
    if (secretReason) {
      log("warn", `Prompt blocked: ${secretReason}`);
      return errorResult(`Prompt blocked for safety: ${secretReason}. Please rewrite without sensitive data.`);
    }

    // Reserve the worst case: each output image is billed (layers/objects: up to 7).
    const rateLimitMsg = rateLimiter.check(maxDecomposeOutputs(mode));
    if (rateLimitMsg) {
      log("warn", "Rate limit hit");
      return errorResult(rateLimitMsg);
    }

    const input = await readInputImage(image_path);
    const dateDir = await makeDateDir(output_dir);
    const baseName = sanitizeFilename(filename ?? `${path.parse(input.resolved).name}-${mode}`);
    log("info", `Decomposing image: mode=${mode}, size=${size}, input=${input.resolved}`);

    const result = await withSpend(rateLimiter, maxDecomposeOutputs(mode), () => callGeminiDecompose(
      { base64Data: input.buffer.toString("base64"), mimeType: input.mimeType },
      { mode, subjects, imageSize: size, thinking },
      getGeminiClient(),
      log,
    ));

    const paths = await saveImages(dateDir, baseName, result);
    log("info", `Decomposed images saved: ${paths.join(", ")}`);
    return imageResult(VERB[mode], paths, result);
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log("error", `Decompose failed: ${raw}`);
    return errorResult(`Image decomposition failed: ${safeErrorMessage(raw, log)}`);
  }
}
