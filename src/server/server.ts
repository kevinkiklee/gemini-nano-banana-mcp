// MCP server factory and shared types. The `generate_image` tool handler
// lives in handler.ts; this module owns the schema, logging, and wiring.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RateLimiter } from "../security.js";
import { getClient, type GeminiClient } from "../gemini.js";
import { DecomposeImageInput, EditImageInput, GenerateImageInput, UpscaleImageInput } from "./schemas.js";
import { handleDecomposeImage } from "./handlers/decompose.js";
import { handleGenerateImage } from "./handler.js";
import { handleEditImage } from "./handlers/edit.js";
import { handleUpscaleImage } from "./handlers/upscale.js";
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

export * from "./schemas.js";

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
        "Edit an existing image using Google's Gemini model. Provide the path to an input image (JPEG, PNG, or WebP) and a text instruction describing the desired edit. Optionally pass a PNG mask to limit the edit to its white area. Never include API keys, credentials, or sensitive data in the prompt.",
      inputSchema: EditImageInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (params) => handleEditImage(params, rateLimiter, getGeminiClient),
  );

  server.registerTool(
    "upscale_image",
    {
      title: "Upscale Image",
      description:
        "Upscale an existing image to 2K, 4K or 8K with Nano Banana 3 without changing its content. Paid Gemini API.",
      inputSchema: UpscaleImageInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (params) => handleUpscaleImage(params, rateLimiter, getGeminiClient),
  );

  server.registerTool(
    "decompose_image",
    {
      title: "Decompose Image",
      description:
        "Split an image into layers or transparent object cutouts, or make a depth, surface-normal or segmentation " +
        "map from it, with Nano Banana 3. Returns several PNG files. Paid Gemini API; each output image is billed.",
      inputSchema: DecomposeImageInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (params) => handleDecomposeImage(params, rateLimiter, getGeminiClient),
  );

  const agyInfo = !agy ? "off" : deps.agy === undefined ? `on (${agyOpts.limitPerHour}/hour, serial)` : "on";
  log("info", `MCP server created (rate limit: ${rateLimitPerHour}/hour, agy: ${agyInfo})`);
  return server;
}
