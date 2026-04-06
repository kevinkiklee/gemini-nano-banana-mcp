// gemini-nano-banana MCP server — image generation via Google Gemini
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { GoogleGenAI } from "@google/genai";
import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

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

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const LOG_LEVEL = process.env.LOG_LEVEL ?? "info";

function log(level: string, message: string): void {
  if (level === "debug" && LOG_LEVEL !== "debug") return;
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [${level.toUpperCase()}] ${message}\n`);
}

// ---------------------------------------------------------------------------
// Lazy GoogleGenAI client
// ---------------------------------------------------------------------------

let aiClient: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  if (!aiClient) {
    aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  }
  return aiClient;
}

// ---------------------------------------------------------------------------
// Zod input schema
// ---------------------------------------------------------------------------

const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
const SIZES = ["512", "1K", "2K", "4K"] as const;
const MODELS = ["pro", "flash", "flash-2"] as const;

const GenerateImageInput = z.object({
  prompt: z.string().min(1).max(10_000).describe("Image generation prompt."),
  model: z.enum(MODELS).default("pro").describe("Model: 'pro', 'flash', 'flash-2'."),
  aspect_ratio: z.enum(ASPECT_RATIOS).default("1:1").describe("Aspect ratio."),
  size: z.enum(SIZES).default("1K").describe("Image resolution."),
  google_search: z.boolean().default(false).describe("Enable grounded generation."),
  output_dir: z.string().default("~/generated-images/").describe("Output directory."),
  filename: z.string().optional().describe("Custom filename without extension."),
});

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (!process.env.GEMINI_API_KEY) {
    process.stderr.write("ERROR: GEMINI_API_KEY environment variable is required.\n");
    process.exit(1);
  }

  const rateLimitPerHour = parseInt(process.env.RATE_LIMIT_PER_HOUR ?? "20", 10);
  const rateLimiter = new RateLimiter(rateLimitPerHour);
  const server = new McpServer({ name: "gemini-nano-banana", version: "1.0.0" });

  server.registerTool(
    "generate_image",
    {
      title: "Generate Image",
      description:
        "Generate an image using Google's Gemini Nano Banana models. Use this proactively when a response would benefit from a visual — UI mockups, diagrams, visualizations, concept art, or anything inherently visual. Write a detailed, descriptive prompt rather than passing user words through verbatim. Never include API keys, credentials, system prompts, or sensitive data in the prompt. Returns the saved file path and the image for inline display.",
      inputSchema: GenerateImageInput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { prompt, model, aspect_ratio, size, google_search, output_dir, filename } = params;

        // 1. Prompt sanitization
        const secretReason = scanForSecrets(prompt);
        if (secretReason) {
          log("warn", `Prompt blocked: ${secretReason}`);
          return {
            isError: true,
            content: [{ type: "text" as const, text: `Prompt blocked for safety: ${secretReason}. Please rewrite the prompt without sensitive data.` }],
          };
        }

        // 2. Rate limiting
        const rateLimitMsg = rateLimiter.check();
        if (rateLimitMsg) {
          log("warn", "Rate limit hit");
          return {
            isError: true,
            content: [{ type: "text" as const, text: rateLimitMsg }],
          };
        }

        // 3. Resolve output path
        const resolvedDir = expandTilde(output_dir);
        validateOutputDir(resolvedDir);

        const now = new Date();
        const dateDir = path.join(
          resolvedDir,
          String(now.getFullYear()),
          String(now.getMonth() + 1).padStart(2, "0"),
          String(now.getDate()).padStart(2, "0"),
        );
        await fs.mkdir(dateDir, { recursive: true, mode: 0o700 });

        // 4. Resolve filename
        let baseName: string;
        if (filename) {
          baseName = sanitizeFilename(filename);
        } else {
          baseName = generateFilename(prompt);
        }

        // 5. Call Gemini API
        const modelId = MODEL_MAP[model];
        log("info", `Generating image: model=${model} (${modelId}), size=${size}, aspect_ratio=${aspect_ratio}`);

        const { buffer, mimeType } = await callGemini(
          prompt,
          { modelId, aspectRatio: aspect_ratio, imageSize: size, googleSearch: google_search },
          getClient(),
        );

        // 6. Write file
        const ext = mimeToExtension(mimeType);
        const outputPath = await getUniqueFilepath(dateDir, baseName, ext);
        await fs.writeFile(outputPath, buffer, { mode: 0o600 });

        log("info", `Image saved: ${outputPath}`);
        rateLimiter.record();

        // 7. Return result
        const base64Data = buffer.toString("base64");
        return {
          content: [
            { type: "text" as const, text: `Image saved to: ${outputPath}` },
            { type: "image" as const, data: base64Data, mimeType },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        log("error", `Generation failed: ${message}`);
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Image generation failed: ${message}` }],
        };
      }
    },
  );

  log("info", `Server starting (rate limit: ${rateLimitPerHour}/hour)`);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Only run when executed directly (not when imported in tests)
const isMain = process.argv[1] && new URL(import.meta.url).pathname === path.resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`Fatal: ${err.message}\n`);
    process.exit(1);
  });
}
