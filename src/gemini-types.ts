// Type definitions for the Gemini API wrapper. Extracted from gemini.ts so
// that module stays under the 150-line convention.

export type BackgroundMode = "auto" | "transparent" | "opaque";

export interface CallGeminiOptions {
  modelId: string;
  aspectRatio: string;
  imageSize: string;
  googleSearch: boolean;
  /** Nano Banana 3 only. "transparent" returns an RGBA PNG. */
  background?: BackgroundMode;
  /** Nano Banana 3 only: return layered SVG plus a flattened PNG preview. */
  svg?: boolean;
  /** Nano Banana 3 only. Model default is medium. */
  thinking?: "minimal" | "medium" | "high";
}

export interface ImageOut {
  buffer: Buffer;
  base64: string;
  mimeType: string;
}

/** The first raster image, plus any other images the model returned
 *  (SVG layers, extra layers or one per upscaled input). */
export interface CallGeminiResult extends ImageOut {
  extras?: ImageOut[];
}

export interface GeminiInlineData {
  data?: string;
  mimeType?: string;
}

export interface GeminiPart {
  text?: string;
  inlineData?: GeminiInlineData;
}

export interface GeminiCandidate {
  content?: { parts?: GeminiPart[] };
}

export interface GeminiResponse {
  candidates?: GeminiCandidate[];
}

/** Minimal interface for the Gemini SDK client, used for typing and testability. */
export type GeminiClient = {
  models: {
    // Uses `any` for params to stay compatible with the real SDK's GenerateContentParameters type.
    generateContent(params: any): Promise<GeminiResponse>;
  };
  /** Interactions API (v1beta): background, SVG, upscale and masked edits on Nano Banana 3. */
  interactions?: {
    create(params: any): Promise<any>;
  };
};
