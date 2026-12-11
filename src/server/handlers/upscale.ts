// Pure handler for the `upscale_image` tool: Nano Banana 3's UPSCALE task
// enlarges an input image to 2K/4K/8K without changing its content.

import * as path from "node:path";
import { RateLimiter } from "../../security.js";
import { sanitizeFilename } from "../../utils.js";
import { MODEL_MAP, type GeminiClient } from "../../gemini.js";
import { callGeminiEdit } from "../../gemini-edit.js";
import { safeErrorMessage } from "../../sanitize.js";
import { log } from "../server.js";
import type { UpscaleImageParams, ToolResult } from "../server.js";
import { readInputImage, makeDateDir, saveImages, imageResult, billedImages } from "./files.js";

const errorResult = (text: string): ToolResult => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

export async function handleUpscaleImage(
  params: UpscaleImageParams,
  rateLimiter: RateLimiter,
  getGeminiClient: () => GeminiClient,
): Promise<ToolResult> {
  try {
    const { image_path, size, output_dir, filename } = params;

    const rateLimitMsg = rateLimiter.check();
    if (rateLimitMsg) {
      log("warn", "Rate limit hit");
      return errorResult(rateLimitMsg);
    }

    const input = await readInputImage(image_path);
    const dateDir = await makeDateDir(output_dir);
    const stem = path.parse(input.resolved).name;
    const baseName = sanitizeFilename(filename ?? `${stem}-${size.toLowerCase()}`);
    log("info", `Upscaling image: size=${size}, input=${input.resolved}`);

    const result = await callGeminiEdit(
      { images: [{ base64Data: input.buffer.toString("base64"), mimeType: input.mimeType }] },
      { modelId: MODEL_MAP.nb3, imageSize: size, upscale: true },
      getGeminiClient(),
      log,
    );
    rateLimiter.record(billedImages(result));

    const paths = await saveImages(dateDir, baseName, result);
    log("info", `Upscaled image saved: ${paths.join(", ")}`);
    return imageResult("Upscaled image saved", paths, result);
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log("error", `Upscale failed: ${raw}`);
    return errorResult(`Image upscaling failed: ${safeErrorMessage(raw, log)}`);
  }
}
