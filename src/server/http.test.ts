import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { Server, AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer, checkAuth, shutdown } from "./http.js";
import type { ServerResponse } from "node:http";
import { startSessionReaper, SESSION_TTL_MS } from "./lifecycle.js";
import { sessions } from "./http-helpers.js";
import { readBody } from "./http-helpers.js";
import type { GeminiClient } from "../gemini.js";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";

// ---------------------------------------------------------------------------
// Test helpers — spin up the real HTTP server on an ephemeral port and hit
// it with real fetch() calls. This gives us integration coverage of the full
// stack: auth gate, routing, health endpoint, error handler, and the JSON
// helper in http-routes.ts.
// ---------------------------------------------------------------------------

let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  // Silence log() output so the test runner stays readable.
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterAll(() => {
  stderrSpy.mockRestore();
});

beforeEach(() => {
  // Each test gets a fresh session map so state doesn't leak between tests.
  sessions.clear();
});

/**
 * Start the server on an ephemeral port, return the base URL and a cleanup
 * function. Using port 0 lets the kernel pick a free port so tests can run
 * in parallel without collisions.
 */
async function startServer(
  options: { authToken?: string; getClient?: () => import("../gemini.js").GeminiClient } = {},
): Promise<{ baseUrl: string; close: () => Promise<void>; server: Server }> {
  const server = createHttpServer({
    authToken: options.authToken,
    serverDeps: options.getClient ? { getClient: options.getClient } : undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  return { baseUrl, close, server };
}

// ---------------------------------------------------------------------------
// Health endpoint
// ---------------------------------------------------------------------------

describe("GET /health", () => {
  it("returns 200 with status, sessions count, and uptime", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/health`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("ok");
      expect(typeof body.sessions).toBe("number");
      expect(typeof body.uptime).toBe("number");
    } finally {
      await close();
    }
  });

  it("is unauthenticated even when MCP_AUTH_TOKEN is set", async () => {
    const { baseUrl, close } = await startServer({ authToken: "secret-token" });
    try {
      const res = await fetch(`${baseUrl}/health`);
      expect(res.status).toBe(200);
    } finally {
      await close();
    }
  });
});

// ---------------------------------------------------------------------------
// Bearer token auth gate
// ---------------------------------------------------------------------------

describe("auth gate", () => {
  it("rejects requests with no Authorization header when token is set", async () => {
    const { baseUrl, close } = await startServer({ authToken: "secret-token" });
    try {
      const res = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error.message).toBe("Unauthorized");
    } finally {
      await close();
    }
  });

  it("rejects requests with the wrong Bearer token", async () => {
    const { baseUrl, close } = await startServer({ authToken: "secret-token" });
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
        body: "{}",
      });
      expect(res.status).toBe(401);
    } finally {
      await close();
    }
  });

  it("accepts requests with the correct Bearer token", async () => {
    const { baseUrl, close } = await startServer({ authToken: "secret-token" });
    try {
      // Correct auth, but an empty object payload — we expect to get past the
      // 401 check and hit the "first request must be initialize" error (400).
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(res.status).not.toBe(401);
    } finally {
      await close();
    }
  });

  it("allows requests when no token is configured", async () => {
    const { baseUrl, close } = await startServer(); // no token
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      // No token, no auth required → we get past the gate (non-401 response).
      expect(res.status).not.toBe(401);
    } finally {
      await close();
    }
  });

  it("returns 401 (not 500) when a header's byte length differs from its string length", () => {
    // Regression unit-test: compare via byte length, not string length.
    // `timingSafeEqual` throws on unequal Buffer lengths. We can't trigger
    // this through fetch() (the WHATWG Headers spec restricts header values
    // to Latin-1 / ByteString), but Node's raw http server happily accepts
    // multi-byte bytes in headers from a hand-crafted request, so we exercise
    // checkAuth directly to ensure the fix is correct.
    const status = vi.fn();
    const end = vi.fn();
    const writeHead = vi.fn();
    const res = { writeHead, end, headersSent: false } as unknown as ServerResponse;
    // 7 ASCII bytes ("Bearer ") + 10 multi-byte chars (3 bytes each) = 37 bytes
    // but 17 *characters*. The expected "Bearer abcdefghij" is also 17
    // characters / 17 bytes. The buggy code would proceed into timingSafeEqual
    // and throw a TypeError. The fix compares byte buffers, so we expect a
    // clean 401 instead.
    const badHeader = "Bearer ✓✓✓✓✓✓✓✓✓✓";
    expect(badHeader.length).toBe(17);
    expect(Buffer.byteLength(badHeader)).toBeGreaterThan(17);
    const req = { headers: { authorization: badHeader } } as unknown as IncomingMessage;
    expect(() => checkAuth(req, res, "abcdefghij")).not.toThrow();
    expect(writeHead).toHaveBeenCalledWith(401, expect.anything());
  });
});

// ---------------------------------------------------------------------------
// Routing — unknown paths and unsupported methods
// ---------------------------------------------------------------------------

describe("routing", () => {
  it("returns 404 for unknown paths", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/unknown-path`);
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe("Not found");
    } finally {
      await close();
    }
  });

  it("returns 405 for unsupported methods on /mcp", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/mcp`, { method: "PUT" });
      expect(res.status).toBe(405);
    } finally {
      await close();
    }
  });

  it("routes an MCP POST request through handleMcpPost", async () => {
    const { baseUrl, close } = await startServer();
    try {
      // Missing session-id + not an initialize request → 400 from handleMcpPost.
      // This is proof that the request reached the MCP POST handler.
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "something", id: 1 }),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.message).toMatch(/initialize/);
    } finally {
      await close();
    }
  });

  it("returns 400 on malformed JSON body", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not-valid-json",
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.message).toBe("Parse error");
    } finally {
      await close();
    }
  });
});

// ---------------------------------------------------------------------------
// Session-scoped GET/DELETE — requires mcp-session-id header
// ---------------------------------------------------------------------------

describe("GET /mcp", () => {
  it("returns 400 when mcp-session-id header is missing", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/mcp`);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.message).toMatch(/mcp-session-id/);
    } finally {
      await close();
    }
  });

  it("returns 404 when the session doesn't exist", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        headers: { "mcp-session-id": "nonexistent-session-id" },
      });
      expect(res.status).toBe(404);
    } finally {
      await close();
    }
  });
});

describe("DELETE /mcp", () => {
  it("returns 400 when mcp-session-id header is missing", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
      expect(res.status).toBe(400);
    } finally {
      await close();
    }
  });

  it("returns 404 when the session doesn't exist", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "DELETE",
        headers: { "mcp-session-id": "nonexistent-session-id" },
      });
      expect(res.status).toBe(404);
    } finally {
      await close();
    }
  });
});

describe("POST /mcp with unknown session-id", () => {
  it("returns 404 when the claimed session doesn't exist", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "mcp-session-id": "nonexistent-session-id",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
      });
      expect(res.status).toBe(404);
    } finally {
      await close();
    }
  });
});

// ---------------------------------------------------------------------------
// Full MCP handshake — uses the real SDK client to exercise the initialize
// flow and tool call path end-to-end. This is what gives us coverage of the
// session-creation branches in http-routes.ts and the tool-handler arrow
// function in server.ts.
// ---------------------------------------------------------------------------

function makeFakeGeminiClient(): GeminiClient {
  const fakeBase64 = Buffer.from("fake-image-bytes").toString("base64");
  return {
    models: {
      generateContent: vi.fn().mockResolvedValue({
        candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
      }),
    },
  };
}

describe("full MCP handshake via SDK client", () => {
  it("initializes a session and lists the generate_image tool", async () => {
    const { baseUrl, close } = await startServer({ getClient: makeFakeGeminiClient });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    const client = new Client({ name: "test-client", version: "0.0.1" });
    try {
      await client.connect(transport);
      const result = await client.listTools();
      expect(result.tools).toHaveLength(4);
      const names = result.tools.map((t: { name: string }) => t.name).sort();
      expect(names).toEqual(["decompose_image", "edit_image", "generate_image", "upscale_image"]);
    } finally {
      await client.close().catch(() => {});
      await close();
    }
  });

  it("DELETE /mcp with an active session invokes the happy path and fires onclose", async () => {
    const { baseUrl, close } = await startServer({ getClient: makeFakeGeminiClient });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    const client = new Client({ name: "test-client", version: "0.0.1" });
    try {
      await client.connect(transport);
      expect(sessions.size).toBe(1);
      const sessionId = Array.from(sessions.keys())[0];

      // Issue a raw DELETE /mcp with the active session ID. This exercises
      // the handleMcpDelete happy path (line 152) AND, because the server
      // transport closes, the transport.onclose callback (lines 103-106)
      // that removes the session from the map.
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "DELETE",
        headers: { "mcp-session-id": sessionId },
      });
      // Any non-error status counts — the SDK transport may return 200 or 204.
      expect(res.status).toBeLessThan(400);

      // Give the onclose callback a moment to run.
      await new Promise((r) => setTimeout(r, 50));
      expect(sessions.size).toBe(0);
    } finally {
      await client.close().catch(() => {});
      await close();
    }
  });

  it("calls generate_image through the HTTP transport and receives an image", async () => {
    // Custom $HOME sandbox so the file write succeeds.
    const fs = await import("node:fs");
    const os = await import("node:os");
    const pathMod = await import("node:path");
    const sandbox = fs.mkdtempSync(pathMod.join(os.homedir(), ".nano-http-test-"));
    try {
      const { baseUrl, close } = await startServer({ getClient: makeFakeGeminiClient });
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
      const client = new Client({ name: "test-client", version: "0.0.1" });
      try {
        await client.connect(transport);
        const result = await client.callTool({
          name: "generate_image",
          arguments: {
            prompt: "A test sunset via HTTP",
            output_dir: sandbox,
          },
        });
        expect(result.isError).toBeFalsy();
        expect(Array.isArray(result.content)).toBe(true);
        const content = result.content as Array<{ type: string; text?: string }>;
        expect(content.some((c) => c.type === "text" && c.text?.includes("Image saved to:"))).toBe(true);
        expect(content.some((c) => c.type === "image")).toBe(true);
      } finally {
        await client.close().catch(() => {});
        await close();
      }
    } finally {
      const fsAgain = await import("node:fs");
      if (fsAgain.existsSync(sandbox)) {
        fsAgain.rmSync(sandbox, { recursive: true, force: true });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

describe("shutdown", () => {
  it("closes the server and calls exit(0) on clean shutdown", async () => {
    const { server, close } = await startServer();
    const exit = vi.fn();
    shutdown(server, "SIGTERM", exit);

    // Wait for server.close() to fire the callback.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(exit).toHaveBeenCalledWith(0);

    // Already closed by shutdown, so close() is a no-op but safe.
    await close().catch(() => {});
  });

  it("logs the received signal", async () => {
    const { server } = await startServer();
    const exit = vi.fn();
    shutdown(server, "SIGINT", exit);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const calls = (stderrSpy.mock.calls as unknown as Array<[string]>).flat();
    expect(calls.some((c) => typeof c === "string" && c.includes("SIGINT"))).toBe(true);
  });

  it("closes active sessions before stopping the server", async () => {
    const { baseUrl, server, close } = await startServer({ getClient: makeFakeGeminiClient });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    const client = new Client({ name: "test-client", version: "0.0.1" });
    try {
      await client.connect(transport);
      expect(sessions.size).toBe(1);
      const exit = vi.fn();
      shutdown(server, "SIGTERM", exit);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      // The session map should have been cleared by the shutdown loop.
      expect(sessions.size).toBe(0);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      await client.close().catch(() => {});
      await close().catch(() => {});
    }
  });

  it("hard-exits with code 1 after timeout when server.close stalls", async () => {
    vi.useFakeTimers();
    // Create a server but don't start it — server.close() will call back
    // immediately, but we mock it to stall so the 5s timeout fires.
    const { createServer } = await import("node:http");
    const fakeServer = createServer();
    // Override close to never call the callback.
    fakeServer.close = vi.fn().mockReturnValue(fakeServer) as any;
    const exit = vi.fn();
    shutdown(fakeServer, "SIGTERM", exit);
    // Before timeout: exit not called (close never fires).
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(exit).toHaveBeenCalledWith(1);
    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Body size limit
// ---------------------------------------------------------------------------

describe("body size limit", () => {
  it("returns 413 when POST body exceeds 1 MB", async () => {
    const { baseUrl, close } = await startServer();
    try {
      const largeBody = "x".repeat(1024 * 1024 + 1);
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: largeBody,
      });
      expect(res.status).toBe(413);
      const body = await res.json();
      expect(body.error.message).toBe("Request body too large");
    } finally {
      await close();
    }
  });
});

// ---------------------------------------------------------------------------
// readBody direct unit tests — covers branches that the integration test
// can't trigger (post-rejection chunks, stream-level error events).
// ---------------------------------------------------------------------------

describe("readBody", () => {
  it("rejects on a stream error event", async () => {
    const req = Readable.from([]) as unknown as IncomingMessage;
    const promise = readBody(req);
    req.emit("error", new Error("stream blew up"));
    await expect(promise).rejects.toThrow("stream blew up");
  });

  it("ignores additional chunks once it has already rejected for size", async () => {
    // Build a custom Readable that pushes a too-large chunk followed by
    // another chunk after the rejection. The post-reject chunk must be
    // dropped via the `if (rejected) return;` guard.
    const big = Buffer.alloc(1024 * 1024 + 1, "x");
    const followUp = Buffer.from("late chunk");
    const stream = new Readable({ read() {} }) as unknown as IncomingMessage;
    const promise = readBody(stream);
    stream.emit("data", big);
    stream.emit("data", followUp);
    stream.emit("end");
    await expect(promise).rejects.toThrow("Request body too large");
  });
});

// ---------------------------------------------------------------------------
// Session reaping
// ---------------------------------------------------------------------------

describe("session reaper", () => {
  it("removes sessions older than SESSION_TTL_MS", async () => {
    vi.useFakeTimers();
    const { baseUrl, close, server } = await startServer({ getClient: makeFakeGeminiClient });
    try {
      // Use real timers briefly to do the MCP handshake, then switch to fake.
      vi.useRealTimers();
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
      const client = new Client({ name: "test-client", version: "0.0.1" });
      await client.connect(transport);
      expect(sessions.size).toBe(1);

      // Backdate the session's createdAt to be older than the TTL.
      const sessionId = Array.from(sessions.keys())[0];
      const session = sessions.get(sessionId)!;
      session.createdAt = Date.now() - SESSION_TTL_MS - 1;

      vi.useFakeTimers();
      const reaper = startSessionReaper();
      // Advance past the reap interval (60s).
      await vi.advanceTimersByTimeAsync(61_000);
      expect(sessions.has(sessionId)).toBe(false);
      clearInterval(reaper);

      vi.useRealTimers();
      await client.close().catch(() => {});
    } finally {
      vi.useRealTimers();
      await close().catch(() => {});
    }
  });
});
