// Pure handler for the `edit_image` tool. Validates the input image (and an
// optional mask), sends them to Gemini with the editing prompt, and saves the result.

import { scanForSecrets, RateLimiter } from "../../security.js";
import { sanitizeFilename, generateFilename } from "../../utils.js";
import { MODEL_MAP, type GeminiClient } from "../../gemini.js";
import { callGeminiEdit, type InputImage } from "../../gemini-edit.js";
import { getImageDimensions, dimensionsToSizeKey } from "../../image-meta.js";
import { safeErrorMessage } from "../../sanitize.js";
import { log } from "../server.js";
import type { EditImageParams, ToolResult } from "../server.js";
import { readInputImage, makeDateDir, saveImages, imageResult, billedImages } from "./files.js";

export type { EditImageParams } from "../server.js";

const errorResult = (text: string): ToolResult => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

export async function handleEditImage(
  params: EditImageParams,
  rateLimiter: RateLimiter,
  getGeminiClient: () => GeminiClient,
): Promise<ToolResult> {
  try {
    const { image_path, prompt, model, size, mask_path, background, thinking, output_dir, filename } = params;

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

    const input = await readInputImage(image_path);
    const images: InputImage[] = [{ base64Data: input.buffer.toString("base64"), mimeType: input.mimeType }];
    if (mask_path) {
      const mask = await readInputImage(mask_path);
      if (mask.mimeType !== "image/png") return errorResult("Mask must be a PNG file.");
      const a = getImageDimensions(input.buffer);
      const b = getImageDimensions(mask.buffer);
      if (!a || !b || a.width !== b.width || a.height !== b.height) {
        return errorResult("Mask must be the same size as the input image.");
      }
      images[0].role = "base";
      images.push({ base64Data: mask.buffer.toString("base64"), mimeType: mask.mimeType, role: "mask" });
    }

    // Default output size: match the input's.
    let imageSize: string | undefined = size;
    if (!imageSize) {
      const dims = getImageDimensions(input.buffer);
      imageSize = dims ? dimensionsToSizeKey(dims) : "1K";
    }

    const dateDir = await makeDateDir(output_dir);
    const baseName = filename ? sanitizeFilename(filename) : generateFilename(prompt);
    const modelId = MODEL_MAP[model];
    log("info", `Editing image: model=${model} (${modelId}), size=${imageSize}, mask=${!!mask_path}, input=${input.resolved}`);

    const result = await callGeminiEdit({ images, prompt }, { modelId, imageSize, background, thinking }, getGeminiClient(), log);
    rateLimiter.record(billedImages(result));

    const paths = await saveImages(dateDir, baseName, result);
    log("info", `Edited image saved: ${paths.join(", ")}`);
    return imageResult("Edited image saved", paths, result);
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log("error", `Edit failed: ${raw}`);
    return errorResult(`Image editing failed: ${safeErrorMessage(raw, log)}`);
  }
}
