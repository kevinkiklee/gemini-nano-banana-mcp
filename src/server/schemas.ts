// Zod input schemas for the MCP tools. Re-exported from server.ts.

import * as z from "zod/v4";
import { MODEL_KEYS } from "../gemini.js";
import { DECOMPOSE_MODES } from "../gemini-decompose.js";

const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9",
  "1:4", "4:1", "1:8", "8:1"] as const;
const SIZES = ["512", "1K", "2K", "4K", "8K"] as const;
const BACKGROUNDS = ["auto", "transparent", "opaque"] as const;

const outputDir = z.string().default("~/generated-images/").describe("Output directory (must resolve to a path within $HOME).");
const filename = z.string().optional().describe("Custom filename without extension (1-200 chars, alphanumeric required).");
const imagePath = (what: string) => z.string().min(1).describe(`Path to ${what}. Must resolve within $HOME.`);
const background = z.enum(BACKGROUNDS).optional().describe(
  "nb3 only. transparent returns a PNG with an alpha channel; auto lets the model decide.",
);
const thinking = z.enum(["minimal", "medium", "high"]).optional().describe(
  "nb3 only. How hard the model reasons before drawing (default medium). high helps text, layout and counts; minimal is fastest.",
);

export const GenerateImageInput = z.object({
  prompt: z.string().min(1).max(10_000).describe("Image generation prompt."),
  model: z.enum(MODEL_KEYS).default("nb3").describe(
    "nb3 (default): Nano Banana 3, newest, cheapest per image, up to 8K. pro: Nano Banana Pro. " +
      "flash-2: Nano Banana 2, the only one with 512. flash: the original Nano Banana, no size control.",
  ),
  aspect_ratio: z.enum(ASPECT_RATIOS).default("1:1").describe("Aspect ratio. 1:4, 4:1, 1:8, 8:1: nb3 and flash-2 only."),
  size: z.enum(SIZES).default("1K").describe(
    "Image resolution. 8K is nb3 only (clamped to 4K elsewhere); 512 is flash-2 only (1K elsewhere).",
  ),
  google_search: z.boolean().default(false).describe("Enable grounded generation."),
  background,
  thinking,
  svg: z.boolean().default(false).describe(
    "nb3 only. Also return the image as a layered SVG file (plus a PNG preview). Not with google_search.",
  ),
  output_dir: outputDir,
  filename,
  backend: z.enum(["auto", "agy", "api"]).optional().describe(
    "auto (default): Antigravity CLI on the Google AI subscription, falling back to the paid API. " +
      "agy: subscription only (~30–40 s; model, size and google_search are ignored). api: paid Gemini API only. " +
      "background, svg and thinking always use the API.",
  ),
});

export type GenerateImageParams = z.infer<typeof GenerateImageInput>;

const EDIT_SIZES = ["1K", "2K", "4K", "8K"] as const;

export const EditImageInput = z.object({
  image_path: imagePath("input image (JPEG, PNG, or WebP)"),
  prompt: z.string().min(1).max(10_000).describe("Editing instruction for the image."),
  model: z.enum(["nb3", "pro"]).default("nb3").describe("Model key: nb3 (Nano Banana 3, default) or pro."),
  size: z.enum(EDIT_SIZES).optional().describe("Output size (default: match input dimensions). 8K is nb3 only."),
  mask_path: imagePath(
    "an optional PNG mask, the same size as the input: white pixels mark the area to edit, the rest is kept. nb3 only",
  ).optional(),
  background,
  thinking,
  output_dir: outputDir,
  filename,
});

export type EditImageParams = z.infer<typeof EditImageInput>;

export const UpscaleImageInput = z.object({
  image_path: imagePath("the image to upscale (JPEG, PNG, or WebP)"),
  size: z.enum(["2K", "4K", "8K"]).default("4K").describe("Target resolution. Content is kept as is."),
  output_dir: outputDir,
  filename,
});

export type UpscaleImageParams = z.infer<typeof UpscaleImageInput>;

export const DecomposeImageInput = z.object({
  image_path: imagePath("the source image (JPEG, PNG, or WebP)"),
  mode: z.enum(DECOMPOSE_MODES).default("layers").describe(
    "layers: background plate + one transparent PNG per subject, back to front. objects: one transparent cutout " +
      "per object. depth: metric depth map. normals: surface normal map. segmentation: one solid color per object.",
  ),
  subjects: z.string().max(500).optional().describe(
    "Optional: which subjects or objects to separate or focus on (e.g. 'the dog, the bench').",
  ),
  size: z.enum(["1K", "2K", "4K"]).default("2K").describe("Output resolution. Each output image is billed separately."),
  thinking,
  output_dir: outputDir,
  filename,
});

export type DecomposeImageParams = z.infer<typeof DecomposeImageInput>;
