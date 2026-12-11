// Nano Banana 3's image → images capabilities. Google documents no request
// field for any of them: each is a prompt on the Interactions API, with PNG
// output and high thinking (per Google's examples, 2026-12).
//   layers       one opaque inpainted background plate + one transparent layer per subject, back to front
//   objects      one transparent cutout per object
//   depth        monocular metric depth map (rainbow, black at 0 m → white at infinity)
//   normals      surface normal map, RGB-encoded
//   segmentation instance map: each object a solid color, the rest black

import type { LogFn } from "./sanitize.js";
import type { CallGeminiResult, GeminiClient } from "./gemini-types.js";
import { MODEL_MAP } from "./gemini-models.js";
import { callInteraction, type ThinkingLevel } from "./gemini-interactions.js";

export const DECOMPOSE_MODES = ["layers", "objects", "depth", "normals", "segmentation"] as const;
export type DecomposeMode = (typeof DECOMPOSE_MODES)[number];

/** Multi-image outputs at 2K+ run long; Google warns of unary timeouts. */
const DECOMPOSE_TIMEOUT_MS = 300_000;

/** Every output image is billed. Prompts cap subjects at 6, so layers ≤ 7 and objects ≤ 6. */
const MAX_SUBJECTS = 6;
export function maxDecomposeOutputs(mode: DecomposeMode): number {
  return mode === "layers" ? MAX_SUBJECTS + 1 : mode === "objects" ? MAX_SUBJECTS : 1;
}

export function decomposePrompt(mode: DecomposeMode, subjects?: string): string {
  const hint = subjects?.trim();
  switch (mode) {
    case "layers":
      return "Decompose this scene into separate raster layers in back-to-front order: first return one opaque " +
        "inpainted background plate with the foreground subjects removed, then return each foreground subject as " +
        `its own separate image with a transparent background, preserving canvas alignment. Return at most ` +
        `${MAX_SUBJECTS} foreground subjects.` + (hint ? ` Foreground subjects, back to front: ${hint}.` : "");
    case "objects":
      return `Extract ${hint || "each distinct foreground object"} from this image onto a transparent background, ` +
        `returning one separate image per object (at most ${MAX_SUBJECTS}), preserving canvas alignment.`;
    case "depth":
      return "Produce a monocular metric depth map of this image using a rainbow gradient, black at 0 m to white at infinity." +
        (hint ? ` Focus on: ${hint}.` : "");
    case "normals":
      return "Produce a surface normal map of this image, encoded as RGB with R = (1 - nx) / 2 * 255, " +
        "G = (1 + ny) / 2 * 255, B = (1 + nz) / 2 * 255." + (hint ? ` Focus on: ${hint}.` : "");
    case "segmentation":
      return `Produce an instance segmentation map of this image: fill each distinct ${hint || "object"} ` +
        "with its own solid color and make every other pixel black.";
  }
}

export interface DecomposeOptions {
  mode: DecomposeMode;
  subjects?: string;
  imageSize: string;
  thinking?: ThinkingLevel;
}

export function callGeminiDecompose(
  image: { base64Data: string; mimeType: string },
  o: DecomposeOptions,
  client: GeminiClient,
  logger: LogFn = () => {},
): Promise<CallGeminiResult> {
  return callInteraction({
    model: MODEL_MAP.nb3,
    prompt: decomposePrompt(o.mode, o.subjects),
    images: [{ data: image.base64Data, mimeType: image.mimeType }],
    imageSize: o.imageSize,
    mimeType: "image/png",
    // Layers keep an opaque background plate; transparent here would clear it too.
    background: o.mode === "objects" ? "transparent" : undefined,
    thinkingLevel: o.thinking ?? "high",
  }, DECOMPOSE_TIMEOUT_MS, client, {
    blocked: "Image decomposition blocked by Gemini safety filters. Try another image or prompt.",
    noImage: "Model did not return a decomposed image",
  }, logger);
}
