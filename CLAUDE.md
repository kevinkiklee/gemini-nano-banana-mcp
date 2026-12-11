# gemini-nano-banana-mcp

Global MCP server for image generation using Google Gemini Nano Banana models.

## Commands

- `pnpm build` — Compile TypeScript to dist/
- `pnpm dev` — Run stdio transport directly with tsx (development)
- `pnpm dev:http` — Run HTTP transport directly with tsx (development)
- `pnpm serve` — Run HTTP transport from compiled dist/ (production)
- `pnpm test` — Run tests with Vitest
- `pnpm test:watch` — Run tests in watch mode

## Conventions

- **All source files must be under 150 lines.** If a file approaches the limit, split it into focused modules.

## Architecture

Shared libraries in `src/`, server entry points in `src/server/`:

- `src/utils.ts` — File/path utilities (slugify, sanitize, expand, unique filepath)
- `src/secret-patterns.ts` — `SECRET_PATTERNS` constant (~28 regexes)
- `src/security.ts` — `scanForSecrets`, `RateLimiter` class
- `src/sanitize.ts` — `quarantineModelText` (untrusted model output) and `safeErrorMessage` (error-message allowlist for MCP tool output)
- `src/gemini-models.ts` — MODEL_MAP, MODEL_KEYS, per-model `imageSize` table (`fitImageSize`), option checks (`assertModelOptions`, static "Not supported:" errors), per-size timeout (`timeoutMsFor`)
- `src/gemini.ts` — callGemini wrapper, lazy client singleton (`apiVersion: "v1beta"`), resetClient (re-exports the model registry)
- `src/gemini-edit.ts` — callGeminiEdit: edits, masked edits, upscales
- `src/gemini-interactions.ts` — Interactions API path (`ai.interactions.create`, `store: false`) for background, svg, upscale and masks. `generateContent` 400s on those fields (verified live 2026-12-10), and Interactions needs v1beta
- `src/gemini-decompose.ts` — decompose_image modes (layers, objects, depth, normals, segmentation). Google documents no field for these: each is a fixed prompt on Interactions, PNG out, `thinking_level: high`; objects adds `background: transparent`, layers must not (it would clear the background plate)
- `src/gemini-response.ts` — extractImages: first raster image is primary (shown inline), the rest (SVG, layers) are `extras`
- `src/server/schemas.ts` — Zod schemas for generate_image, edit_image, upscale_image, decompose_image (re-exported by server.ts)
- `src/server/handlers/{edit,upscale,decompose,files}.ts` — edit, upscale and decompose handlers; files.ts holds input checks, the dated output dir, saving extras and the inline guard (≤5 MB, ≤8000 px)
- `src/gemini-retry.ts` — isTransientError, isOverloaded, backoffDelayMs, MAX_ATTEMPTS (retry primitives)
- `src/agy.ts` — Antigravity CLI backend (`callAgy`, `resolveAgyBin`): subscription-quota images via agy's `image-generator` subagent; `generate_image` `backend: auto` tries it first, then the API
- `src/agy-throttle.ts` — Serial FIFO queue, post-call spacing (`AGY_MIN_INTERVAL_MS`, default 5s), and hourly cap (`AGY_RATE_LIMIT_PER_HOUR`, default 30) for `agy` subprocesses
- `src/agy-lock.ts` — Cross-process lockfile (`agy.lock`, stale-PID recovery) and atomic JSON state (`agy-state.json` in `AGY_STATE_DIR`, default `~/.cache/gemini-nano-banana-mcp`)
- `src/gemini-types.ts` — Gemini API type definitions (options, result, response shapes, GeminiClient)
- `src/server/server.ts` — `log()`, ToolResult type, `createMcpServer()` factory registering the four tools
- `src/server/handler.ts` — `handleGenerateImage()` pure tool handler
- `src/server/index.ts` — Stdio entry point (local / Claude Code)
- `src/server/http.ts` — HTTP server setup, auth gate (timing-safe), main entry
- `src/server/http-routes.ts` — MCP POST/GET/DELETE route handlers
- `src/server/http-helpers.ts` — Session registry (with TTL), readBody (1MB limit), json helper
- `src/server/lifecycle.ts` — Session reaper, graceful shutdown

Tests are colocated per module: `utils.test.ts`, `security.test.ts`, `sanitize.test.ts`, `gemini.test.ts`, `server/server.test.ts`, `server/http.test.ts`, `agy.test.ts`, `server/handler-agy.test.ts`, `gemini-edit.test.ts`, `gemini-features.test.ts`, `server/schema.test.ts`, `server/handlers/{features,decompose}.test.ts`.

## Security invariants

- **Never embed model-returned strings, raw exception messages from external APIs, or other untrusted content into MCP tool output (`content[].text`).** Tool output is treated as trusted context by the calling LLM. Thrown `Error` messages inside the tool handler eventually become tool output, so they are subject to the same rule. When a text decline comes back from Gemini, route it through `quarantineModelText` (which logs but returns `void`) and throw a static generic error instead.
- `src/secret-patterns.ts` is the single source of truth for credential shapes. Add new patterns there, not inline in `security.ts`.

## Key Dependencies

- `@modelcontextprotocol/sdk` — MCP server framework (import from `@modelcontextprotocol/sdk/server/mcp.js`)
- `@google/genai` — Google Gemini SDK (`ai.models.generateContent()` with `config.imageConfig.{aspectRatio, imageSize}`; `imageSize` only on models listed in `MODEL_SIZES`)
- `zod` — Input validation (import from `zod/v4`)

## Registration

Registered globally in `~/.claude.json` under the `mcpServers` key. Requires `GEMINI_API_KEY` env var (API fallback and `edit_image`). Tests pin `IMAGE_BACKEND=api` in `vitest.config.ts` so the suite never runs the real `agy`.
The registration runs `src/server/index.ts` through `node_modules/.bin/tsx`, so `dist/` isn't used locally. After any code change, reconnect the server (`/mcp`) or restart Claude Code.

## Testing

All utility functions, security scanning, rate limiting, API wrapper, handler, and HTTP server have unit + integration tests.
Run `pnpm test:coverage` for a coverage report.

## Models

Registry, per-model sizes and timeouts live in `src/gemini-models.ts`.

- `nb3` → `gemini-nano-banana-3` (default; Nano Banana 3, GA 2026-12-08, 1K–8K, paid tier only)
- `pro` → `gemini-3-pro-image` (Nano Banana Pro, 1K–4K)
- `flash-2` → `gemini-3.1-flash-image` (Nano Banana 2, the only one with 512)
- `flash` → `gemini-2.5-flash-image` (no `imageSize`; shuts down 2027-03-15)

The `*-preview` IDs shut down 2026-06-25. `fitImageSize` clamps out-of-range sizes instead of letting the API 400.
