// Model registry: tool keys → Gemini model IDs, each model's accepted
// `imageSize` values and options, and the per-size request timeout.

// Nano Banana 3 (GA 2026-12-08) is the default: newest, and a quarter of pro's
// price per image. The *-preview IDs pro and flash-2 used were shut down
// 2026-06-25; these are their GA IDs. gemini-2.5-flash-image shuts down 2027-03-15.
export const MODEL_MAP = {
  nb3: "gemini-nano-banana-3",
  pro: "gemini-3-pro-image",
  flash: "gemini-2.5-flash-image",
  "flash-2": "gemini-3.1-flash-image",
} as const;

export type ModelKey = keyof typeof MODEL_MAP;

/** Tuple of accepted model keys — derived from MODEL_MAP so the Zod
 *  enum in server.ts can't drift out of sync if a new model is added. */
export const MODEL_KEYS = Object.keys(MODEL_MAP) as [ModelKey, ...ModelKey[]];

const NB3 = MODEL_MAP.nb3;

/** `imageSize` values each model accepts. gemini-2.5-flash-image takes none. */
const MODEL_SIZES: Record<string, readonly string[]> = {
  [NB3]: ["1K", "2K", "4K", "8K"],
  "gemini-3-pro-image": ["1K", "2K", "4K"],
  "gemini-3.1-flash-image": ["512", "1K", "2K", "4K"],
};

/** Clamp a requested size to the model's range (512 → 1K, 8K → 4K); undefined = omit. */
export function fitImageSize(modelId: string, imageSize: string): string | undefined {
  const sizes = MODEL_SIZES[modelId];
  if (!sizes) return undefined;
  if (sizes.includes(imageSize)) return imageSize;
  return imageSize === "512" ? sizes[0] : sizes[sizes.length - 1];
}

/** 4K/8K renders run long, so they get a longer timeout. */
export function timeoutMsFor(imageSize?: string): number {
  return imageSize === "4K" || imageSize === "8K" ? 180_000 : 60_000;
}

const TALL_WIDE_RATIOS = new Set(["1:4", "4:1", "1:8", "8:1"]);
const TALL_WIDE_MODELS = new Set<string>([NB3, MODEL_MAP["flash-2"]]);

export interface ModelOptionCheck {
  aspectRatio?: string;
  background?: string;
  svg?: boolean;
  googleSearch?: boolean;
  thinking?: string;
}

/**
 * Throw a static, allowlisted "Not supported:" error for an option the model
 * would reject with a 400 (whose raw text never reaches tool output).
 */
export function assertModelOptions(modelId: string, o: ModelOptionCheck): void {
  if (o.aspectRatio && TALL_WIDE_RATIOS.has(o.aspectRatio) && !TALL_WIDE_MODELS.has(modelId)) {
    throw new Error("Not supported: aspect ratios 1:4, 4:1, 1:8 and 8:1 need model nb3 or flash-2.");
  }
  if (o.background && o.background !== "auto" && modelId !== NB3) {
    throw new Error("Not supported: background needs model nb3.");
  }
  if (o.svg && modelId !== NB3) throw new Error("Not supported: svg needs model nb3.");
  if (o.thinking && modelId !== NB3) throw new Error("Not supported: thinking needs model nb3.");
  if (o.svg && o.googleSearch) throw new Error("Not supported: svg can't be combined with google_search.");
}
