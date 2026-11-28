// HTTP route handlers for the Streamable HTTP MCP transport.
// Session registry, body reader, and JSON helper live in http-helpers.ts.

import { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer, log, type ServerDeps } from "./server.js";
import { sessions, readBody, json } from "./http-helpers.js";

// Re-export so existing callers (http.ts, tests) don't need a second import.
export { sessions, json } from "./http-helpers.js";

/** POST /mcp — initialize a new session or route to an existing one. */
export async function handleMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  serverDeps: ServerDeps = {},
): Promise<void> {
  let body: string;
  try {
    body = await readBody(req);
  } catch {
    json(res, 413, { jsonrpc: "2.0", error: { code: -32000, message: "Request body too large" }, id: null });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    json(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    return;
  }

  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (sessionId) {
    const session = sessions.get(sessionId);
    if (session) {
      await session.transport.handleRequest(req, res, parsed);
      return;
    }
    json(res, 404, { jsonrpc: "2.0", error: { code: -32000, message: "Session not found" }, id: null });
    return;
  }

  if (!isInitializeRequest(parsed)) {
    json(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "First request must be an initialize request" },
      id: null,
    });
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      sessions.set(id, { transport, createdAt: Date.now() });
      log("info", `Session created: ${id} (active: ${sessions.size})`);
    },
  });

  transport.onclose = () => {
    const id = transport.sessionId;
    if (id) {
      sessions.delete(id);
      log("info", `Session closed: ${id} (active: ${sessions.size})`);
    }
  };

  // agy runs on the host operator's Google subscription; remote HTTP clients
  // get the API backend only unless a caller injects a generator explicitly.
  const server = createMcpServer({ ...serverDeps, agy: serverDeps.agy ?? null });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsed);
}

/** GET /mcp — SSE stream for server-to-client notifications. */
export async function handleMcpGet(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId) {
    json(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Missing mcp-session-id header" }, id: null });
    return;
  }
  const session = sessions.get(sessionId);
  if (!session) {
    json(res, 404, { jsonrpc: "2.0", error: { code: -32000, message: "Session not found" }, id: null });
    return;
  }
  await session.transport.handleRequest(req, res);
}

/** DELETE /mcp — explicit session teardown by the client. */
export async function handleMcpDelete(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId) {
    json(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Missing mcp-session-id header" }, id: null });
    return;
  }
  const session = sessions.get(sessionId);
  if (!session) {
    json(res, 404, { jsonrpc: "2.0", error: { code: -32000, message: "Session not found" }, id: null });
    return;
  }
  await session.transport.handleRequest(req, res);
}
