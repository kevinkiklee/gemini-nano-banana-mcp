// Pure handler for the `generate_image` tool. Extracted from server.ts so
// both modules stay under the 150-line convention.

import { scanForSecrets, RateLimiter } from "../security.js";
import { sanitizeFilename, generateFilename } from "../utils.js";
import { callGemini, MODEL_MAP, type GeminiClient, type CallGeminiResult } from "../gemini.js";
import type { AgyGenerator } from "../agy.js";
import { AgyRateLimitError } from "../agy-throttle.js";
import { safeErrorMessage } from "../sanitize.js";
import { log } from "./server.js";
import type { GenerateImageParams, ToolResult } from "./server.js";
import { makeDateDir, saveImages, imageResult, withSpend } from "./handlers/files.js";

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
    const { background, svg = false, thinking } = params;

    const secretReason = scanForSecrets(prompt);
    if (secretReason) {
      log("warn", `Prompt blocked: ${secretReason}`);
      return errorResult(`Prompt blocked for safety: ${secretReason}. Please rewrite without sensitive data.`);
    }

    if (backend === "agy" && !agy) {
      return errorResult("agy backend unavailable: Antigravity CLI not found. Set AGY_BIN or use backend: 'api'.");
    }
    // agy can't do transparency, SVG or a thinking level; it would silently ignore them.
    const apiOnly = svg || thinking !== undefined || (background !== undefined && background !== "auto");
    if (apiOnly && backend === "agy") {
      return errorResult("Not supported: background, svg and thinking need backend 'api' or 'auto'.");
    }

    const dateDir = await makeDateDir(output_dir);
    const baseName = filename ? sanitizeFilename(filename) : generateFilename(prompt);
    let image: CallGeminiResult | undefined;
    let used = "api";
    if (backend !== "api" && agy && !apiOnly) {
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
      const modelId = MODEL_MAP[model];
      log("info", `Generating image: model=${model} (${modelId}), size=${size}, aspect_ratio=${aspect_ratio}` +
        `${background ? `, background=${background}` : ""}${svg ? ", svg" : ""}`);
      // Slots are taken before the call and settled as soon as it returns:
      // Google has billed by then, so a later local failure still counts.
      image = await withSpend(rateLimiter, 1, () => callGemini(
        prompt,
        { modelId, aspectRatio: aspect_ratio, imageSize: size, googleSearch: google_search, background, svg, thinking },
        getGeminiClient(),
        log,
      ));
    }

    const paths = await saveImages(dateDir, baseName, image);
    log("info", `Image saved: ${paths.join(", ")}`);
    return imageResult("Image saved", paths, image, ` (backend: ${used})`);
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log("error", `Generation failed: ${raw}`);
    return errorResult(`Image generation failed: ${safeErrorMessage(raw, log)}`);
  }
}
