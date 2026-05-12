// Shared helpers for the HTTP transport layer: session registry, body reader,
// and JSON response helper. Extracted from http-routes.ts so both modules
// stay under the 150-line convention.

import { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

/** Session entry with creation timestamp for TTL-based reaping. */
export interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  createdAt: number;
}

// In-memory session registry. Lost on restart — clients must re-initialize
// after a deploy. For multi-instance deployments behind a load balancer
// you'd need sticky sessions (or a shared session store).
export const sessions = new Map<string, SessionEntry>();

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] | null = [];
    let totalBytes = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        rejected = true;
        // Release accumulated chunks immediately so an attacker can't pin
        // up-to-1MB of memory per rejected request while the socket drains.
        chunks = null;
        reject(new Error("Request body too large"));
        // Resume the stream so the socket drains instead of hanging,
        // but don't accumulate any more data.
        req.resume();
        return;
      }
      chunks!.push(chunk);
    });
    req.on("end", () => {
      if (!rejected && chunks) resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    req.on("error", (err) => { if (!rejected) reject(err); });
  });
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
