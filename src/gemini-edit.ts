// Gemini image-editing wrapper: reads an input image, sends it with a text
// prompt, and extracts the edited image from the response. Reuses retry/
// backoff and quarantine infrastructure from gemini.ts and gemini-retry.ts.

import { quarantineModelText, type LogFn } from "./sanitize.js";
import {
  isTransientError, isOverloaded, delay, backoffDelayMs, MAX_ATTEMPTS,
} from "./gemini-retry.js";
import type {
  CallGeminiResult, GeminiClient, GeminiResponse,
} from "./gemini-types.js";

export interface EditImageOptions {
  modelId: string;
  imageSize?: string;
}

export interface EditImageInput {
  base64Data: string;
  mimeType: string;
  prompt: string;
}

/**
 * Send an image + text prompt to Gemini for editing. Returns the edited image.
 * Retries on 429/503/network up to MAX_ATTEMPTS with full-jitter backoff.
 */
export async function callGeminiEdit(
  input: EditImageInput,
  options: EditImageOptions,
  client: GeminiClient,
  logger: LogFn = () => {},
): Promise<CallGeminiResult> {
  const { base64Data, mimeType, prompt } = input;
  const { modelId, imageSize } = options;

  const contents = [
    { inlineData: { mimeType, data: base64Data } },
    { text: prompt },
  ];

  const imageConfig: Record<string, string> = {};
  if (imageSize) imageConfig.imageSize = imageSize;

  const makeRequest = (): Promise<GeminiResponse> => {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Gemini API timeout after 60s")), 60_000);
    });
    const request = client.models.generateContent({
      model: modelId,
      contents,
      config: {
        responseModalities: ["IMAGE", "TEXT"],
        imageConfig: Object.keys(imageConfig).length > 0 ? imageConfig : undefined,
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
            "Image model is currently overloaded (503). Retry in a few minutes.",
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
    throw new Error("Image editing blocked by Gemini safety filters. Try rephrasing the prompt.");
  }

  const parts = candidates[0]?.content?.parts;
  if (!parts || parts.length === 0) {
    throw new Error("No content returned from Gemini API.");
  }

  // Extract image and optional text from the response
  const imagePart = parts.find((p) => p.inlineData);
  if (!imagePart?.inlineData) {
    const textPart = parts.find((p) => p.text);
    quarantineModelText(textPart?.text, logger);
    throw new Error("Model did not return an edited image");
  }

  const { data, mimeType: outMime } = imagePart.inlineData;
  if (!data) throw new Error("No image data returned from Gemini API.");

  const buffer = Buffer.from(data, "base64");
  return { buffer, base64: data, mimeType: outMime ?? "image/png" };
}
