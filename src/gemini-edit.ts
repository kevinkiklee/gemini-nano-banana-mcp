// Gemini image-input wrapper: sends one or more input images (with an
// optional prompt) and extracts the result. Backs `edit_image` (prompt, with
// an optional mask) and `upscale_image` (task UPSCALE, no prompt). Reuses the
// retry/timeout and quarantine primitives shared with gemini.ts.

import type { LogFn } from "./sanitize.js";
import { withRetries, withTimeout } from "./gemini-retry.js";
import type { BackgroundMode, CallGeminiResult, GeminiClient, GeminiResponse } from "./gemini-types.js";
import { assertModelOptions, fitImageSize, timeoutMsFor } from "./gemini-models.js";
import { extractImages } from "./gemini-response.js";
import { callInteraction, type ThinkingLevel } from "./gemini-interactions.js";

export interface EditImageOptions {
  modelId: string;
  imageSize?: string;
  /** Nano Banana 3 only. */
  background?: BackgroundMode;
  /** Nano Banana 3 only: upscale the input image(s) instead of editing. */
  upscale?: boolean;
  /** Nano Banana 3 only. */
  thinking?: ThinkingLevel;
}

export interface InputImage {
  base64Data: string;
  mimeType: string;
  /** Masked edit: the image to edit, and a same-size PNG whose white pixels mark the area. */
  role?: "base" | "mask";
}

export interface EditImageInput {
  images: InputImage[];
  /** Required for edits; must be omitted for upscales (the API rejects text). */
  prompt?: string;
}

/**
 * Send images (+ prompt) to Gemini and return the resulting image(s).
 * Retries on 429/503/network up to MAX_ATTEMPTS with full-jitter backoff.
 */
export async function callGeminiEdit(
  input: EditImageInput,
  options: EditImageOptions,
  client: GeminiClient,
  logger: LogFn = () => {},
): Promise<CallGeminiResult> {
  const { modelId, imageSize, background, upscale, thinking } = options;
  assertModelOptions(modelId, { background, thinking });
  if ((upscale || input.images.some((i) => i.role)) && modelId !== "gemini-nano-banana-3") {
    throw new Error("Not supported: masks and upscaling need model nb3.");
  }

  const size = imageSize ? fitImageSize(modelId, imageSize) : undefined;
  const timeoutMs = timeoutMsFor(size);
  const msgs = {
    blocked: "Image editing blocked by Gemini safety filters. Try rephrasing the prompt.",
    noImage: "Model did not return an edited image",
  };

  // Masks, upscaling and background exist only on the Interactions API.
  const bg = background === "auto" ? undefined : background;
  if (upscale || bg || input.images.some((i) => i.role)) {
    return callInteraction({
      model: modelId,
      prompt: input.prompt,
      images: input.images.map((i) => ({ data: i.base64Data, mimeType: i.mimeType, role: i.role })),
      imageSize: size,
      background: bg,
      task: upscale ? "upscale" : undefined,
      thinkingLevel: thinking,
    }, timeoutMs, client, msgs, logger);
  }

  const contents: Record<string, unknown>[] = input.images.map((img) => ({
    inlineData: { mimeType: img.mimeType, data: img.base64Data },
  }));
  if (input.prompt) contents.push({ text: input.prompt });
  const imageConfig: Record<string, string> = {};
  if (size) imageConfig.imageSize = size;

  const response = await withRetries<GeminiResponse>(
    () => withTimeout(() => client.models.generateContent({
      model: modelId,
      contents,
      config: {
        responseModalities: ["IMAGE", "TEXT"],
        imageConfig: Object.keys(imageConfig).length > 0 ? imageConfig : undefined,
        ...(thinking ? { thinkingConfig: { thinkingLevel: thinking.toUpperCase() } } : {}),
      },
    }), timeoutMs),
    "Image model is currently overloaded (503). Retry in a few minutes.",
  );

  return extractImages(response, msgs, logger);
}
