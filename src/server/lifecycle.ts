// HTTP server lifecycle: session reaping and graceful shutdown.
// Extracted from http.ts so that module stays under the 150-line convention.

import { Server } from "node:http";
import { sessions } from "./http-helpers.js";
import { log } from "./server.js";

/** Session TTL in ms — sessions idle for longer than this get reaped. */
export const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SESSION_REAP_INTERVAL_MS = 60 * 1000; // check every minute

/** Start a periodic sweeper that removes sessions older than SESSION_TTL_MS. */
export function startSessionReaper(): ReturnType<typeof setInterval> {
  return setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.createdAt > SESSION_TTL_MS) {
        session.transport.close().catch(() => {});
        sessions.delete(id);
        log("info", `Reaped idle session: ${id} (active: ${sessions.size})`);
      }
    }
  }, SESSION_REAP_INTERVAL_MS);
}

/**
 * Graceful shutdown: close active MCP sessions, then close the HTTP server,
 * then exit. The 5-second `setTimeout` is a safety net — if a hung session
 * blocks `server.close()`, we hard-exit instead of stalling forever and
 * getting SIGKILL'd by the orchestrator anyway.
 *
 * `exit` is injectable so tests can verify the exit path without actually
 * calling `process.exit`.
 */
export function shutdown(
  server: Server,
  signal: string,
  exit: (code: number) => void = process.exit,
): void {
  log("info", `Received ${signal}, shutting down...`);
  for (const [id, session] of sessions) {
    session.transport.close().catch(() => {});
    sessions.delete(id);
  }
  server.close(() => {
    log("info", "Server stopped");
    exit(0);
  });
  setTimeout(() => exit(1), 5000).unref();
}
