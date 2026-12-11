// Pure handler for the `generate_image` tool. Extracted from server.ts so
// both modules stay under the 150-line convention.

import * as path from "node:path";
import * as fs from "node:fs/promises";
import { scanForSecrets, RateLimiter } from "../security.js";
import {
  expandTilde, validateOutputDir, sanitizeFilename,
  generateFilename, mimeToExtension, getUniqueFilepath,
} from "../utils.js";
import { callGemini, MODEL_MAP, type GeminiClient, type CallGeminiResult } from "../gemini.js";
import type { AgyGenerator } from "../agy.js";
import { AgyRateLimitError } from "../agy-throttle.js";
import { safeErrorMessage } from "../sanitize.js";
import { log } from "./server.js";
import type { GenerateImageParams, ToolResult } from "./server.js";

const errorResult = (text: string): ToolResult => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

/**
 * Pure handler for the `generate_image` tool. Exported so tests can call it
 * directly without instantiating an `McpServer` or wiring up a transport.
 *
 * The `rateLimiter`, `getGeminiClient` and `agy` deps are injected so tests
 * can provide fakes. Production wiring happens in `createMcpServer`.
 *
 * Backends: `agy` uses the Antigravity CLI (subscription quota, serialized +
 * capped via `agy-throttle.ts`), `api` the metered Gemini API, `auto` tries
 * agy and falls back to the API. `rateLimiter` guards API spend only.
 */
export async function handleGenerateImage(
  params: GenerateImageParams,
  rateLimiter: RateLimiter,
  getGeminiClient: () => GeminiClient,
  agy: AgyGenerator | null = null,
): Promise<ToolResult> {
  try {
    const { prompt, model, aspect_ratio, size, google_search, output_dir, filename, backend = "auto" } = params;

    const secretReason = scanForSecrets(prompt);
    if (secretReason) {
      log("warn", `Prompt blocked: ${secretReason}`);
      return errorResult(`Prompt blocked for safety: ${secretReason}. Please rewrite without sensitive data.`);
    }

    if (backend === "agy" && !agy) {
      return errorResult("agy backend unavailable: Antigravity CLI not found. Set AGY_BIN or use backend: 'api'.");
    }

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
    let image: CallGeminiResult | undefined;
    let used = "api";
    if (backend !== "api" && agy) {
      log("info", `Generating image via agy: aspect_ratio=${aspect_ratio}`);
      try {
        image = await agy(prompt, aspect_ratio);
        used = "agy";
      } catch (err: unknown) {
        log("warn", `agy failed: ${err instanceof Error ? err.message : String(err)}`);
        if (backend === "agy") {
          if (err instanceof AgyRateLimitError) throw err;
          throw new Error("agy image generation failed. Check server logs or use backend: 'api'.");
        }
      }
    }

    if (!image) {
      const rateLimitMsg = rateLimiter.check();
      if (rateLimitMsg) {
        log("warn", "Rate limit hit");
        return errorResult(rateLimitMsg);
      }
      const modelId = MODEL_MAP[model];
      log("info", `Generating image: model=${model} (${modelId}), size=${size}, aspect_ratio=${aspect_ratio}`);
      image = await callGemini(
        prompt,
        { modelId, aspectRatio: aspect_ratio, imageSize: size, googleSearch: google_search },
        getGeminiClient(),
        log,
      );
      // Record the slot as soon as the API call succeeds — Google already
      // consumed quota, so any later local failure must still count.
      rateLimiter.record();
    }
    const { buffer, base64: base64Data, mimeType } = image;

    const ext = mimeToExtension(mimeType);
    const outputPath = await getUniqueFilepath(dateDir, baseName, ext);
    await fs.writeFile(outputPath, buffer, { mode: 0o600 });
    log("info", `Image saved: ${outputPath}`);

    return {
      content: [
        { type: "text", text: `Image saved to: ${outputPath} (backend: ${used})` },
        { type: "image", data: base64Data, mimeType },
      ],
    };
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log("error", `Generation failed: ${raw}`);
    return errorResult(`Image generation failed: ${safeErrorMessage(raw, log)}`);
  }
}
