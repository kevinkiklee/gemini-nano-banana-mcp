// Nano Banana 3 features the Gemini API exposes only through the Interactions
// API (v1beta): transparent/opaque background, layered SVG, upscaling and
// masked edits. `generateContent` rejects their fields with a 400 (verified
// live 2026-12-10), so these calls go through `ai.interactions.create`.

import type { LogFn } from "./sanitize.js";
import { withRetries, withTimeout } from "./gemini-retry.js";
import type { CallGeminiResult, GeminiClient, GeminiPart, GeminiResponse } from "./gemini-types.js";
import { extractImages, type ExtractMessages } from "./gemini-response.js";

export interface InteractionImage {
  data: string;
  mimeType: string;
  /** Masked edit role → `image_metadata.reference_type`. */
  role?: "base" | "mask";
}

export interface InteractionRequest {
  model: string;
  prompt?: string;
  images?: InteractionImage[];
  aspectRatio?: string;
  imageSize?: string;
  background?: string;
  task?: "upscale" | "svg_layering";
  googleSearch?: boolean;
  /** "image/png" for layers, cutouts and maps (JPEG artifacts ruin them). */
  mimeType?: string;
  thinkingLevel?: ThinkingLevel;
}

export type ThinkingLevel = "minimal" | "medium" | "high";

interface InteractionContent { type?: string; text?: string; data?: string; mime_type?: string }
interface InteractionStep { type?: string; content?: InteractionContent[] }
export interface InteractionResponse { status?: string; steps?: InteractionStep[] }

const REFERENCE = { base: "base_image", mask: "mask" } as const;

/** Request body for `interactions.create`. `store: false` keeps it off Google's servers. */
export function buildInteractionParams(r: InteractionRequest): Record<string, unknown> {
  const images = (r.images ?? []).map((img) => ({
    type: "image",
    data: img.data,
    mime_type: img.mimeType,
    ...(img.role ? { annotations: [{ type: "image_metadata", reference_type: REFERENCE[img.role] }] } : {}),
  }));
  const text = r.prompt ? [{ type: "text", text: r.prompt }] : [];
  const format: Record<string, string> = { type: "image" };
  if (r.aspectRatio) format.aspect_ratio = r.aspectRatio;
  if (r.imageSize) format.image_size = r.imageSize;
  if (r.background) format.background = r.background;
  if (r.mimeType) format.mime_type = r.mimeType;
  const generation: Record<string, unknown> = {};
  if (r.task) generation.image_config = { task: r.task };
  if (r.thinkingLevel) generation.thinking_level = r.thinkingLevel;
  return {
    model: r.model,
    store: false,
    input: images.length > 0 ? [...images, ...text] : (r.prompt ?? ""),
    response_format: format,
    ...(Object.keys(generation).length > 0 ? { generation_config: generation } : {}),
    ...(r.googleSearch ? { tools: [{ type: "google_search" }] } : {}),
  };
}

/** Flatten every model_output step into generateContent's shape so extractImages applies. */
export function interactionToResponse(r: InteractionResponse): GeminiResponse {
  const parts: GeminiPart[] = [];
  for (const step of r.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const c of step.content ?? []) {
      if (c.data) parts.push({ inlineData: { data: c.data, mimeType: c.mime_type } });
      else if (c.text) parts.push({ text: c.text });
    }
  }
  return parts.length > 0 ? { candidates: [{ content: { parts } }] } : { candidates: [] };
}

export async function callInteraction(
  req: InteractionRequest,
  timeoutMs: number,
  client: GeminiClient,
  msgs: ExtractMessages,
  logger: LogFn,
): Promise<CallGeminiResult> {
  const api = client.interactions;
  if (!api) throw new Error("Not supported: this client has no Interactions API.");
  const params = buildInteractionParams(req);
  const response = await withRetries<InteractionResponse>(
    () => withTimeout(() => api.create(params), timeoutMs),
    "Image model is currently overloaded (503). Retry in a few minutes.",
  );
  return extractImages(interactionToResponse(response ?? {}), msgs, logger);
}
