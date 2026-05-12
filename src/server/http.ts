// gemini-nano-banana MCP server — HTTP entry point for cloud deployment.
// Wraps the same `createMcpServer()` factory used by stdio mode, but exposes
// it over the MCP Streamable HTTP transport so multiple remote clients can
// connect. Each client gets its own session (and its own rate limiter).

import { createServer, IncomingMessage, ServerResponse, Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import * as path from "node:path";
import { log, type ServerDeps } from "./server.js";
import { sessions, json, handleMcpPost, handleMcpGet, handleMcpDelete } from "./http-routes.js";
import { shutdown, startSessionReaper } from "./lifecycle.js";

// Re-export for test convenience.
export { shutdown } from "./lifecycle.js";

/**
 * Bearer token auth gate. Uses constant-time comparison to prevent timing
 * oracle attacks. If `authToken` is undefined we let everything through.
 *
 * Byte-length parity (not string-length) is checked before `timingSafeEqual`
 * — the latter throws on unequal Buffer lengths, which would surface as a
 * 500 instead of a 401 if an attacker sent a multi-byte UTF-8 header that
 * happened to match the expected string length.
 */
export function checkAuth(
  req: IncomingMessage,
  res: ServerResponse,
  authToken: string | undefined,
): boolean {
  if (!authToken) return true;
  const header = req.headers.authorization;
  if (header) {
    const headerBuf = Buffer.from(header);
    const expectedBuf = Buffer.from(`Bearer ${authToken}`);
    if (headerBuf.length === expectedBuf.length && timingSafeEqual(headerBuf, expectedBuf)) {
      return true;
    }
  }
  json(res, 401, { jsonrpc: "2.0", error: { code: -32000, message: "Unauthorized" }, id: null });
  return false;
}

/** Options for `createHttpServer`. */
export interface HttpServerOptions {
  authToken?: string;
  serverDeps?: ServerDeps;
}

/**
 * Build an `http.Server` wired up with all MCP routes, health endpoint,
 * and auth gate. Does NOT call `.listen()`.
 */
export function createHttpServer(options: HttpServerOptions = {}): Server {
  const authToken = options.authToken ?? process.env.MCP_AUTH_TOKEN;
  const serverDeps = options.serverDeps ?? {};

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = req.method?.toUpperCase() ?? "GET";

    if (url.pathname === "/health" && method === "GET") {
      json(res, 200, { status: "ok", sessions: sessions.size, uptime: process.uptime() });
      return;
    }

    if (!checkAuth(req, res, authToken)) return;

    try {
      if (url.pathname === "/mcp") {
        if (method === "POST") return await handleMcpPost(req, res, serverDeps);
        if (method === "GET") return await handleMcpGet(req, res);
        if (method === "DELETE") return await handleMcpDelete(req, res);
        res.writeHead(405).end();
        return;
      }
      json(res, 404, { error: "Not found" });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", `Request error: ${message}`);
      if (!res.headersSent) {
        json(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
      }
    }
  });

  server.requestTimeout = 30_000;
  return server;
}

function main(): void {
  if (!process.env.GEMINI_API_KEY) {
    process.stderr.write("ERROR: GEMINI_API_KEY environment variable is required.\n");
    process.exit(1);
  }

  const PORT = parseInt(process.env.PORT ?? "3000", 10);
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65_535) {
    process.stderr.write(`ERROR: PORT must be an integer 0-65535 (got: ${process.env.PORT}).\n`);
    process.exit(1);
  }
  const HOST = process.env.HOST ?? "0.0.0.0";
  const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;

  const httpServer = createHttpServer({ authToken: AUTH_TOKEN });
  const reaper = startSessionReaper();

  httpServer.listen(PORT, HOST, () => {
    log("info", `HTTP server listening on ${HOST}:${PORT}`);
    log("info", `MCP endpoint: http://${HOST}:${PORT}/mcp`);
    log("info", `Health check: http://${HOST}:${PORT}/health`);
    if (AUTH_TOKEN) {
      log("info", "Bearer token auth enabled");
    } else {
      log("warn", "No MCP_AUTH_TOKEN set — server is unauthenticated");
    }
  });

  process.on("SIGTERM", () => { clearInterval(reaper); shutdown(httpServer, "SIGTERM"); });
  process.on("SIGINT", () => { clearInterval(reaper); shutdown(httpServer, "SIGINT"); });
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname === path.resolve(process.argv[1]);
if (isMain) main();
