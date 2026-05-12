// Pure handler for the `generate_image` tool. Extracted from server.ts so
// both modules stay under the 150-line convention.

import * as path from "node:path";
import * as fs from "node:fs/promises";
import { scanForSecrets, RateLimiter } from "../security.js";
import {
  expandTilde, validateOutputDir, sanitizeFilename,
  generateFilename, mimeToExtension, getUniqueFilepath,
} from "../utils.js";
import { callGemini, MODEL_MAP, type GeminiClient } from "../gemini.js";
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
 * The `rateLimiter` and `getGeminiClient` deps are injected so tests can
 * provide fakes. Production wiring happens in `createMcpServer`.
 */
export async function handleGenerateImage(
  params: GenerateImageParams,
  rateLimiter: RateLimiter,
  getGeminiClient: () => GeminiClient,
): Promise<ToolResult> {
  try {
    const { prompt, model, aspect_ratio, size, google_search, output_dir, filename } = params;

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
    log("info", `Generating image: model=${model} (${modelId}), size=${size}, aspect_ratio=${aspect_ratio}`);

    const { buffer, base64: base64Data, mimeType } = await callGemini(
      prompt,
      { modelId, aspectRatio: aspect_ratio, imageSize: size, googleSearch: google_search },
      getGeminiClient(),
      log,
    );

    // Record the rate-limit slot as soon as the API call succeeds — Google
    // already consumed quota on their side, so any subsequent local failure
    // (filename collisions, write errors) must still count against the limit.
    rateLimiter.record();

    const ext = mimeToExtension(mimeType);
    const outputPath = await getUniqueFilepath(dateDir, baseName, ext);
    await fs.writeFile(outputPath, buffer, { mode: 0o600 });
    log("info", `Image saved: ${outputPath}`);

    return {
      content: [
        { type: "text", text: `Image saved to: ${outputPath}` },
        { type: "image", data: base64Data, mimeType },
      ],
    };
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log("error", `Generation failed: ${raw}`);
    return errorResult(`Image generation failed: ${safeErrorMessage(raw, log)}`);
  }
}
