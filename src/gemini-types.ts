// Type definitions for the Gemini API wrapper. Extracted from gemini.ts so
// that module stays under the 150-line convention.

export interface CallGeminiOptions {
  modelId: string;
  aspectRatio: string;
  imageSize: string;
  googleSearch: boolean;
}

export interface CallGeminiResult {
  buffer: Buffer;
  base64: string;
  mimeType: string;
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
};
