// gemini-nano-banana MCP server — image generation via Google Gemini
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { GoogleGenAI } from "@google/genai";

const HOME = homedir();

export const DEFAULT_OUTPUT_DIR = path.join(HOME, "generated-images");

const MIME_EXT_MAP: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpeg",
  "image/webp": ".webp",
};

export function slugify(text: string, maxLen = 50): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLen) return slug;
  const trimmed = slug.slice(0, maxLen);
  const lastDash = trimmed.lastIndexOf("-");
  return lastDash > 0 ? trimmed.slice(0, lastDash) : trimmed;
}

export function sanitizeFilename(name: string): string {
  const sanitized = name
    .replace(/[/\\]/g, "")
    .replace(/\.\./g, "")
    .replace(/\0/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (sanitized.length === 0 || sanitized.length > 200) {
    throw new Error("Filename must be 1-200 characters");
  }
  if (!/[a-zA-Z0-9]/.test(sanitized)) {
    throw new Error("Filename must contain at least one alphanumeric character");
  }
  return sanitized;
}

export function expandTilde(filepath: string): string {
  if (filepath.startsWith("~/") || filepath === "~") {
    return path.join(HOME, filepath.slice(2));
  }
  return path.resolve(filepath);
}

export function validateOutputDir(resolvedDir: string): void {
  const normalized = path.resolve(resolvedDir);
  if (!normalized.startsWith(HOME)) {
    throw new Error(`Output directory must be within $HOME (${HOME}). Got: ${normalized}`);
  }
}

export function mimeToExtension(mime: string): string {
  return MIME_EXT_MAP[mime] ?? ".png";
}

export function generateFilename(prompt: string): string {
  const slug = slugify(prompt, 50);
  const now = new Date();
  const ts = now.toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "");
  return `${slug}-${ts}`;
}

const SECRET_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /sk-[a-zA-Z0-9]{10,}/, reason: "Possible API key detected (sk- prefix)" },
  { pattern: /AIza[a-zA-Z0-9_-]{10,}/, reason: "Possible Google API key detected (AIza prefix)" },
  { pattern: /ghp_[a-zA-Z0-9]{10,}/, reason: "Possible GitHub token detected (ghp_ prefix)" },
  { pattern: /gho_[a-zA-Z0-9]{10,}/, reason: "Possible GitHub OAuth token detected (gho_ prefix)" },
  { pattern: /xoxb-[a-zA-Z0-9-]+/, reason: "Possible Slack bot token detected (xoxb- prefix)" },
  { pattern: /xoxp-[a-zA-Z0-9-]+/, reason: "Possible Slack user token detected (xoxp- prefix)" },
  { pattern: /\$[A-Z_]{2,}/, reason: "Environment variable reference detected ($VAR)" },
  { pattern: /\$\{[A-Z_]+\}/, reason: "Environment variable reference detected (${VAR})" },
  { pattern: /process\.env\./, reason: "process.env reference detected" },
  { pattern: /\.ssh\//, reason: "Sensitive path detected (.ssh/)" },
  { pattern: /\.env\b/, reason: "Sensitive file reference detected (.env)" },
  { pattern: /credentials\b/i, reason: "Sensitive file reference detected (credentials)" },
  { pattern: /\/etc\/shadow/, reason: "Sensitive system file reference detected (/etc/shadow)" },
  { pattern: /[A-Za-z0-9+/=]{101,}/, reason: "Possible embedded base64 data detected (>100 chars)" },
];

export function scanForSecrets(prompt: string): string | null {
  for (const { pattern, reason } of SECRET_PATTERNS) {
    if (pattern.test(prompt)) {
      return reason;
    }
  }
  return null;
}

const ONE_HOUR_MS = 60 * 60 * 1000;

export class RateLimiter {
  private timestamps: number[] = [];
  private limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  check(): string | null {
    const now = Date.now();
    this.timestamps = this.timestamps.filter((t) => now - t < ONE_HOUR_MS);
    if (this.timestamps.length >= this.limit) {
      const oldestInWindow = this.timestamps[0];
      const msUntilSlot = ONE_HOUR_MS - (now - oldestInWindow);
      const minutesUntil = Math.ceil(msUntilSlot / 60_000);
      return `Rate limit reached (${this.limit}/hour). Try again in ~${minutesUntil} minutes.`;
    }
    return null;
  }

  record(): void {
    this.timestamps.push(Date.now());
  }
}

export async function getUniqueFilepath(dir: string, basename: string, ext: string): Promise<string> {
  let candidate = path.join(dir, `${basename}${ext}`);
  let counter = 0;
  while (true) {
    try {
      await fs.access(candidate);
      counter++;
      candidate = path.join(dir, `${basename}-${counter}${ext}`);
    } catch {
      return candidate;
    }
  }
}

export const MODEL_MAP: Record<string, string> = {
  pro: "gemini-3-pro-image-preview",
  flash: "gemini-2.5-flash-image",
  "flash-2": "gemini-3.1-flash-image-preview",
};

interface CallGeminiOptions {
  modelId: string;
  aspectRatio: string;
  imageSize: string;
  googleSearch: boolean;
}

interface CallGeminiResult {
  buffer: Buffer;
  mimeType: string;
}

function isTransientError(err: unknown): boolean {
  if (err instanceof Error && "status" in err) {
    const status = (err as any).status;
    return status === 429 || status === 503;
  }
  if (err instanceof TypeError) return true;
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callGemini(
  prompt: string,
  options: CallGeminiOptions,
  client: any,
): Promise<CallGeminiResult> {
  const { modelId, aspectRatio, imageSize, googleSearch } = options;

  const makeRequest = () => {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Gemini API timeout after 60s")), 60_000),
    );
    const request = client.models.generateContent({
      model: modelId,
      contents: prompt,
      config: {
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { aspectRatio, imageSize },
        tools: googleSearch ? [{ googleSearch: {} }] : undefined,
      },
    });
    return Promise.race([request, timeout]);
  };

  let response: any;
  try {
    response = await makeRequest();
  } catch (err: unknown) {
    if (isTransientError(err)) {
      await delay(2000);
      response = await makeRequest();
    } else {
      throw err;
    }
  }

  const candidates = response?.candidates;
  if (!candidates || candidates.length === 0) {
    throw new Error("Image generation blocked by Gemini safety filters. Try rephrasing the prompt.");
  }

  const parts = candidates[0]?.content?.parts;
  if (!parts || parts.length === 0) {
    throw new Error("No content returned from Gemini API.");
  }

  const imagePart = parts.find((p: any) => p.inlineData);
  if (!imagePart) {
    const textPart = parts.find((p: any) => p.text);
    const reason = textPart?.text ?? "Unknown reason";
    throw new Error(`Model declined to generate image: ${reason}`);
  }

  const { data, mimeType } = imagePart.inlineData;
  const buffer = Buffer.from(data, "base64");
  return { buffer, mimeType: mimeType ?? "image/png" };
}
