// Pull every image out of a Gemini response. Shared by the generate, edit and
// upscale wrappers. Text the model returns in place of an image is untrusted:
// it is quarantined (logged only) and replaced with a static error.

import { quarantineModelText, type LogFn } from "./sanitize.js";
import type { CallGeminiResult, GeminiResponse, ImageOut } from "./gemini-types.js";

export interface ExtractMessages {
  blocked: string;
  noImage: string;
}

const isRaster = (mime: string) => mime.startsWith("image/") && mime !== "image/svg+xml";

/**
 * Return the first raster image as the primary result (it is what gets shown
 * inline) and every other image, SVG included, as `extras`.
 */
export function extractImages(
  response: GeminiResponse | undefined,
  msgs: ExtractMessages,
  logger: LogFn,
): CallGeminiResult {
  if (!response) throw new Error("Gemini API failed without response");
  const candidates = response.candidates;
  if (!candidates || candidates.length === 0) throw new Error(msgs.blocked);

  const parts = candidates[0]?.content?.parts;
  if (!parts || parts.length === 0) throw new Error("No content returned from Gemini API.");

  const images: ImageOut[] = [];
  for (const p of parts) {
    if (!p.inlineData?.data) continue;
    const mimeType = p.inlineData.mimeType ?? "image/png";
    images.push({ buffer: Buffer.from(p.inlineData.data, "base64"), base64: p.inlineData.data, mimeType });
  }
  if (images.length === 0) {
    if (parts.some((p) => p.inlineData)) throw new Error("No image data returned from Gemini API.");
    quarantineModelText(parts.find((p) => p.text)?.text, logger);
    throw new Error(msgs.noImage);
  }

  const primaryIdx = Math.max(0, images.findIndex((img) => isRaster(img.mimeType)));
  const [primary] = images.splice(primaryIdx, 1);
  return images.length > 0 ? { ...primary, extras: images } : primary;
}
