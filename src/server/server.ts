// MCP server factory and shared types. The `generate_image` tool handler
// lives in handler.ts; this module owns the schema, logging, and wiring.

import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RateLimiter } from "../security.js";
import { getClient, MODEL_KEYS, type GeminiClient } from "../gemini.js";
import { handleGenerateImage } from "./handler.js";
import { handleEditImage } from "./handlers/edit.js";
import { resolveAgyBin, makeAgyGenerator, type AgyGenerator } from "../agy.js";
import { createFileStore, resolveAgyStateDir } from "../agy-lock.js";
import { agyThrottleOptionsFromEnv, throttleAgy } from "../agy-throttle.js";

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const LOG_LEVEL = process.env.LOG_LEVEL ?? "info";

/**
 * Write a log line to stderr. We deliberately bypass console.* and go to
 * stderr directly because the stdio MCP transport uses stdout for JSON-RPC
 * messages — anything written to stdout would corrupt the protocol stream.
 */
export function log(level: string, message: string): void {
  if (level === "debug" && LOG_LEVEL !== "debug") return;
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [${level.toUpperCase()}] ${message}\n`);
}

// ---------------------------------------------------------------------------
// Zod input schema
// ---------------------------------------------------------------------------

const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
const SIZES = ["512", "1K", "2K", "4K"] as const;

export const GenerateImageInput = z.object({
  prompt: z.string().min(1).max(10_000).describe("Image generation prompt."),
  model: z.enum(MODEL_KEYS).default("pro").describe(`Model key — one of: ${MODEL_KEYS.join(", ")}.`),
  aspect_ratio: z.enum(ASPECT_RATIOS).default("1:1").describe("Aspect ratio."),
  size: z.enum(SIZES).default("1K").describe("Image resolution."),
  google_search: z.boolean().default(false).describe("Enable grounded generation."),
  output_dir: z.string().default("~/generated-images/").describe("Output directory (must resolve to a path within $HOME)."),
  filename: z.string().optional().describe("Custom filename without extension (1-200 chars, alphanumeric required)."),
  backend: z.enum(["auto", "agy", "api"]).optional().describe(
    "auto (default): Antigravity CLI on the Google AI subscription, falling back to the paid API. " +
      "agy: subscription only (~30–40 s; model, size and google_search are ignored). api: paid Gemini API only.",
  ),
});

export type GenerateImageParams = z.infer<typeof GenerateImageInput>;

// ---------------------------------------------------------------------------
// edit_image schema
// ---------------------------------------------------------------------------

const EDIT_SIZES = ["1K", "2K", "4K"] as const;

export const EditImageInput = z.object({
  image_path: z.string().min(1).describe("Path to input image (JPEG, PNG, or WebP). Must resolve within $HOME."),
  prompt: z.string().min(1).max(10_000).describe("Editing instruction for the image."),
  model: z.enum(["pro"]).default("pro").describe("Model key — only 'pro' supports image editing."),
  size: z.enum(EDIT_SIZES).optional().describe("Output size (default: match input dimensions). One of: 1K, 2K, 4K."),
  output_dir: z.string().default("~/generated-images/").describe("Output directory (must resolve to a path within $HOME)."),
  filename: z.string().optional().describe("Custom filename without extension (1-200 chars, alphanumeric required)."),
});

export type EditImageParams = z.infer<typeof EditImageInput>;

/** Dependencies that can be swapped by tests. Production passes nothing. */
export interface ServerDeps {
  getClient?: () => GeminiClient;
  /** null disables the agy backend; undefined auto-detects the CLI. */
  agy?: AgyGenerator | null;
}

/**
 * Shape of a tool-handler result we return from `generate_image`.
 * The index signature is required by the MCP SDK's handler type.
 */
export interface ToolResult {
  [x: string]: unknown;
  isError?: true;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
}

// ---------------------------------------------------------------------------
// Server factory — used by both stdio (index.ts) and HTTP (http.ts)
// ---------------------------------------------------------------------------

/**
 * Create a fresh `McpServer` with the `generate_image` tool registered.
 *
 * Called once per stdio process, but called per-session in HTTP mode — each
 * HTTP session gets its own server + rate limiter so users don't share quota.
 */
export function createMcpServer(deps: ServerDeps = {}): McpServer {
  const parsed = parseInt(process.env.RATE_LIMIT_PER_HOUR ?? "20", 10);
  const rateLimitPerHour = Number.isNaN(parsed) || parsed <= 0 ? 20 : parsed;
  const rateLimiter = new RateLimiter(rateLimitPerHour);
  const getGeminiClient = deps.getClient ?? getClient;
  const agyBin = deps.agy === undefined && process.env.IMAGE_BACKEND !== "api" ? resolveAgyBin() : null;
  const agyOpts = agyThrottleOptionsFromEnv();
  const agy = deps.agy !== undefined
    ? deps.agy
    : agyBin
      ? throttleAgy(makeAgyGenerator(agyBin), { ...agyOpts, store: createFileStore(resolveAgyStateDir()) })
      : null;
  const server = new McpServer({ name: "gemini-nano-banana", version: "1.0.0" });

  server.registerTool(
    "generate_image",
    {
      title: "Generate Image",
      description:
        "Generate an image using Google's Gemini Nano Banana models. Write a detailed, descriptive prompt. Never include API keys, credentials, or sensitive data.",
      inputSchema: GenerateImageInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (params) => handleGenerateImage(params, rateLimiter, getGeminiClient, agy),
  );

  server.registerTool(
    "edit_image",
    {
      title: "Edit Image",
      description:
        "Edit an existing image using Google's Gemini model. Provide the path to an input image (JPEG, PNG, or WebP) and a text instruction describing the desired edit. Never include API keys, credentials, or sensitive data in the prompt.",
      inputSchema: EditImageInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (params) => handleEditImage(params, rateLimiter, getGeminiClient),
  );

  const agyInfo = !agy ? "off" : deps.agy === undefined ? `on (${agyOpts.limitPerHour}/hour, serial)` : "on";
  log("info", `MCP server created (rate limit: ${rateLimitPerHour}/hour, agy: ${agyInfo})`);
  return server;
}
