# gemini-nano-banana-mcp

Global MCP server for image generation using Google Gemini Nano Banana models.

## Commands

- `pnpm build` — Compile TypeScript to dist/
- `pnpm dev` — Run directly with tsx (development)
- `pnpm test` — Run tests with Vitest
- `pnpm test:watch` — Run tests in watch mode

## Architecture

Single-file server (`src/index.ts`). All logic in one file: MCP server setup,
tool registration, Gemini API wrapper, utility functions, rate limiter.

Utility functions are exported for unit testing in `src/index.test.ts`.

## Registration

Registered globally in `~/.claude/.mcp.json`. Requires `GEMINI_API_KEY` env var.
