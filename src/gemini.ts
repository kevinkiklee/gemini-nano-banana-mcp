// Gemini API wrapper: SDK call, timeout, retries, response-parsing, and
// quarantine of any model-returned text so it never reaches MCP tool output
// (see docs/specs/2026-04-06-prompt-injection-hardening-design.md).

import { GoogleGenAI } from "@google/genai";
import type { LogFn } from "./sanitize.js";
import { withRetries, withTimeout } from "./gemini-retry.js";
import type { CallGeminiOptions, CallGeminiResult, GeminiClient, GeminiResponse } from "./gemini-types.js";
import { assertModelOptions, fitImageSize, timeoutMsFor } from "./gemini-models.js";
import { extractImages } from "./gemini-response.js";
import { callInteraction } from "./gemini-interactions.js";

export type { CallGeminiOptions, CallGeminiResult, GeminiClient, ImageOut } from "./gemini-types.js";
export { isTransientError, backoffDelayMs, MAX_ATTEMPTS } from "./gemini-retry.js";
export {
  MODEL_MAP, MODEL_KEYS, type ModelKey, fitImageSize, timeoutMsFor, assertModelOptions,
} from "./gemini-models.js";

let aiClient: GoogleGenAI | null = null;

export function getClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY environment variable is not set");
    // v1beta: the Interactions API defaults to v1, which rejects image_config,
    // background and annotations. generateContent already used v1beta.
    aiClient = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });
  }
  return aiClient;
}

/** Drop the cached singleton so the next `getClient()` call re-reads the env var. */
export function resetClient(): void {
  aiClient = null;
}

/** SDK `imageConfig` for a plain generateContent call. */
export function buildImageConfig(o: CallGeminiOptions): Record<string, string> {
  const cfg: Record<string, string> = { aspectRatio: o.aspectRatio };
  const size = fitImageSize(o.modelId, o.imageSize);
  if (size) cfg.imageSize = size;
  return cfg;
}

/** background transparent/opaque and svg exist only on the Interactions API. */
export function needsInteractions(o: { background?: string; svg?: boolean }): boolean {
  return !!o.svg || (o.background !== undefined && o.background !== "auto");
}

/**
 * Call Gemini and extract the generated image(s). Retries on 429/503/network
 * up to MAX_ATTEMPTS with full-jitter backoff. Image models hit capacity
 * events (pro most often), so the final error recommends switching models.
 */
export async function callGemini(
  prompt: string,
  options: CallGeminiOptions,
  client: GeminiClient,
  logger: LogFn = () => {},
): Promise<CallGeminiResult> {
  const { modelId, aspectRatio, googleSearch, background, svg, thinking } = options;
  assertModelOptions(modelId, { aspectRatio, background, svg, googleSearch, thinking });
  // Minimal framing — image models can render prompt text verbatim into images.
  const framedPrompt = `Image description: ${prompt}`;
  const imageConfig = buildImageConfig(options);
  const timeoutMs = timeoutMsFor(imageConfig.imageSize);
  const msgs = {
    blocked: "Image generation blocked by Gemini safety filters. Try rephrasing the prompt.",
    noImage: "Model did not return an image",
  };

  if (needsInteractions(options)) {
    return callInteraction({
      model: modelId, prompt: framedPrompt, aspectRatio, imageSize: imageConfig.imageSize, googleSearch,
      background: background === "auto" ? undefined : background,
      task: svg ? "svg_layering" : undefined,
      thinkingLevel: thinking,
    }, timeoutMs, client, msgs, logger);
  }

  const response = await withRetries<GeminiResponse>(
    () => withTimeout(() => client.models.generateContent({
      model: modelId,
      contents: framedPrompt,
      config: {
        imageConfig,
        tools: googleSearch ? [{ googleSearch: {} }] : undefined,
        ...(thinking ? { thinkingConfig: { thinkingLevel: thinking.toUpperCase() } } : {}),
      },
    }), timeoutMs),
    "Image model is currently overloaded (503). Try another model " +
      "(nb3, flash-2 or flash) or retry in a few minutes.",
  );

  return extractImages(response, msgs, logger);
}
