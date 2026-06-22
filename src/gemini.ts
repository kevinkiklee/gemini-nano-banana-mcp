// Gemini API wrapper: SDK call, timeout, retries, response-parsing, and
// quarantine of any model-returned text so it never reaches MCP tool output
// (see docs/specs/2026-04-06-prompt-injection-hardening-design.md).

import { GoogleGenAI } from "@google/genai";
import { quarantineModelText, type LogFn } from "./sanitize.js";
import {
  isTransientError, isOverloaded, delay, backoffDelayMs, MAX_ATTEMPTS,
} from "./gemini-retry.js";
import type {
  CallGeminiOptions, CallGeminiResult, GeminiClient, GeminiResponse,
} from "./gemini-types.js";

export type { CallGeminiOptions, CallGeminiResult, GeminiClient } from "./gemini-types.js";
export { isTransientError, backoffDelayMs, MAX_ATTEMPTS } from "./gemini-retry.js";

export const MODEL_MAP = {
  pro: "gemini-3-pro-image-preview",
  flash: "gemini-2.5-flash-image",
  "flash-2": "gemini-3.1-flash-image-preview",
} as const;

export type ModelKey = keyof typeof MODEL_MAP;

/** Tuple of accepted model keys — derived from MODEL_MAP so the Zod
 *  enum in server.ts can't drift out of sync if a new model is added. */
export const MODEL_KEYS = Object.keys(MODEL_MAP) as [ModelKey, ...ModelKey[]];

let aiClient: GoogleGenAI | null = null;

export function getClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY environment variable is not set");
    aiClient = new GoogleGenAI({ apiKey });
  }
  return aiClient;
}

/** Drop the cached singleton so the next `getClient()` call re-reads the env var. */
export function resetClient(): void {
  aiClient = null;
}

const NO_512_MODELS = new Set(["gemini-3-pro-image-preview"]);

/** Per Gemini docs, only the Gemini 3 image models accept `imageSize`. */
function buildImageConfig(modelId: string, aspectRatio: string, imageSize: string) {
  const cfg: { aspectRatio: string; imageSize?: string } = { aspectRatio };
  if (modelId.startsWith("gemini-3")) {
    cfg.imageSize = (imageSize === "512" && NO_512_MODELS.has(modelId)) ? "1K" : imageSize;
  }
  return cfg;
}

/**
 * Call Gemini and extract the generated image. Retries on 429/503/network up
 * to MAX_ATTEMPTS with full-jitter backoff. Preview-tier image models 503
 * frequently; pro in particular suffers documented capacity events so the
 * final error recommends switching tiers.
 */
export async function callGemini(
  prompt: string,
  options: CallGeminiOptions,
  client: GeminiClient,
  logger: LogFn = () => {},
): Promise<CallGeminiResult> {
  const { modelId, aspectRatio, imageSize, googleSearch } = options;
  // Minimal framing — image models can render prompt text verbatim into images.
  const framedPrompt = `Image description: ${prompt}`;

  const makeRequest = (): Promise<GeminiResponse> => {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Gemini API timeout after 60s")), 60_000);
    });
    const request = client.models.generateContent({
      model: modelId,
      contents: framedPrompt,
      config: {
        imageConfig: buildImageConfig(modelId, aspectRatio, imageSize),
        tools: googleSearch ? [{ googleSearch: {} }] : undefined,
      },
    });
    return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
  };

  let response: GeminiResponse | undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      response = await makeRequest();
      lastErr = undefined;
      break;
    } catch (err: unknown) {
      lastErr = err;
      if (!isTransientError(err) || attempt === MAX_ATTEMPTS - 1) {
        if (isOverloaded(err)) {
          throw new Error(
            "Image model is currently overloaded (503). Try model: 'flash-2' " +
              "(gemini-3.1-flash-image-preview) or retry in a few minutes.",
          );
        }
        throw err;
      }
      await delay(backoffDelayMs(attempt + 1));
    }
  }
  if (!response) throw lastErr ?? new Error("Gemini API failed without response");

  const candidates = response.candidates;
  if (!candidates || candidates.length === 0) {
    throw new Error("Image generation blocked by Gemini safety filters. Try rephrasing the prompt.");
  }

  const parts = candidates[0]?.content?.parts;
  if (!parts || parts.length === 0) {
    throw new Error("No content returned from Gemini API.");
  }

  const imagePart = parts.find((p) => p.inlineData);
  if (!imagePart?.inlineData) {
    const textPart = parts.find((p) => p.text);
    quarantineModelText(textPart?.text, logger);
    throw new Error("Model did not return an image");
  }

  const { data, mimeType } = imagePart.inlineData;
  if (!data) throw new Error("No image data returned from Gemini API.");
  const buffer = Buffer.from(data, "base64");
  return { buffer, base64: data, mimeType: mimeType ?? "image/png" };
}
