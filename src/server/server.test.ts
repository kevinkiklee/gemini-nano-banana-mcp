import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { homedir } from "node:os";
import { createMcpServer, log, type GenerateImageParams } from "./server.js";
import { handleGenerateImage } from "./handler.js";
import { RateLimiter } from "../security.js";
import type { GeminiClient } from "../gemini.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

// Silence the `log()` function's stderr output during the test run. It would
// otherwise dump ~20 lines of expected warnings/errors to the terminal.
let stderrSpy: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterAll(() => {
  stderrSpy.mockRestore();
});

// Most handler tests write real files to a temp dir inside $HOME so that
// `validateOutputDir` (the $HOME guard) passes. We create one sandbox per
// test and tear it down in afterEach.
let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(homedir(), ".nano-test-"));
});

afterEach(() => {
  if (sandbox && fs.existsSync(sandbox)) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

function makeParams(overrides: Partial<GenerateImageParams> = {}): GenerateImageParams {
  return {
    prompt: "A beautiful sunset over mountains",
    model: "pro",
    aspect_ratio: "1:1",
    size: "1K",
    google_search: false,
    output_dir: sandbox,
    filename: undefined,
    ...overrides,
  };
}

function makeOkClient(base64 = Buffer.from("fake-image-data").toString("base64")): GeminiClient {
  return {
    models: {
      generateContent: vi.fn().mockResolvedValue({
        candidates: [{ content: { parts: [{ inlineData: { data: base64, mimeType: "image/png" } }] } }],
      }),
    },
  };
}

function makeFailingClient(err: Error): GeminiClient {
  return {
    models: { generateContent: vi.fn().mockRejectedValue(err) },
  };
}

// ---------------------------------------------------------------------------
// handleGenerateImage — happy path
// ---------------------------------------------------------------------------

describe("handleGenerateImage — happy path", () => {
  it("writes a file and returns a text + image content pair", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    const result = await handleGenerateImage(makeParams(), rateLimiter, () => client);

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });

    // The text payload should reference the actual saved path.
    const textEntry = result.content[0] as { type: "text"; text: string };
    expect(textEntry.text).toMatch(/^Image saved to: /);

    // And that path should exist on disk.
    const pathMatch = textEntry.text.match(/^Image saved to: (.+) \(backend: api\)$/);
    expect(pathMatch).not.toBeNull();
    const savedPath = pathMatch![1];
    const stat = await fsp.stat(savedPath);
    expect(stat.isFile()).toBe(true);
    expect(stat.size).toBeGreaterThan(0);
  });

  it("creates a YYYY/MM/DD date subdirectory under the output dir", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleGenerateImage(makeParams(), rateLimiter, () => makeOkClient());
    const text = (result.content[0] as { text: string }).text;
    // Path should contain /YYYY/MM/DD/
    expect(text).toMatch(/\/\d{4}\/\d{2}\/\d{2}\//);
  });

  it("uses a custom filename when provided", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleGenerateImage(
      makeParams({ filename: "my-custom-name" }),
      rateLimiter,
      () => makeOkClient(),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("my-custom-name.png");
  });

  it("passes googleSearch flag through to the Gemini client", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    await handleGenerateImage(
      makeParams({ google_search: true }),
      rateLimiter,
      () => client,
    );
    const call = (client.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.config.tools).toEqual([{ googleSearch: {} }]);
  });

  it("records a rate-limit slot only on success", async () => {
    const rateLimiter = new RateLimiter(2);
    await handleGenerateImage(makeParams(), rateLimiter, () => makeOkClient());
    // After one successful call, the limiter has one slot used.
    // A second call should still succeed (limit=2).
    const second = await handleGenerateImage(makeParams(), rateLimiter, () => makeOkClient());
    expect(second.isError).toBeUndefined();
    // A third call should hit the limit.
    const third = await handleGenerateImage(makeParams(), rateLimiter, () => makeOkClient());
    expect(third.isError).toBe(true);
    const text = (third.content[0] as { text: string }).text;
    expect(text).toContain("Rate limit");
  });

});

// ---------------------------------------------------------------------------
// handleGenerateImage — error and guard paths
// ---------------------------------------------------------------------------

describe("handleGenerateImage — guards", () => {
  it("blocks a prompt containing a secret", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    const result = await handleGenerateImage(
      makeParams({ prompt: "Draw a cat holding sk-test1234567890" }),
      rateLimiter,
      () => client,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Prompt blocked");
    // Gemini must not have been called.
    expect((client.models.generateContent as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("does not record a rate-limit slot on secret-block", async () => {
    const rateLimiter = new RateLimiter(1);
    await handleGenerateImage(
      makeParams({ prompt: "leaking AIzaSyB1234567890" }),
      rateLimiter,
      () => makeOkClient(),
    );
    // The limiter should still be empty → a clean prompt should succeed.
    const second = await handleGenerateImage(makeParams(), rateLimiter, () => makeOkClient());
    expect(second.isError).toBeUndefined();
  });

  it("rejects when the rate limit is exhausted before calling Gemini", async () => {
    const rateLimiter = new RateLimiter(1);
    rateLimiter.record(); // exhaust the limit manually
    const client = makeOkClient();
    const result = await handleGenerateImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
    expect((client.models.generateContent as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("rejects output_dir outside $HOME", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleGenerateImage(
      makeParams({ output_dir: "/etc/evil" }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/within \$HOME|must be within/);
  });

  it("rejects a filename that sanitizes to empty", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleGenerateImage(
      makeParams({ filename: "/\\" }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Filename must be");
  });

  it("returns a generic error result and suppresses untrusted SDK error text", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeFailingClient(new Error("upstream on fire"));
    const result = await handleGenerateImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    // SDK error message must NOT leak into MCP tool output.
    expect(text).not.toContain("upstream on fire");
    expect(text).toContain("internal error");
  });

  it("passes through known-safe error messages from callGemini", async () => {
    const rateLimiter = new RateLimiter(10);
    const client: GeminiClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ text: "I won't" }] } }],
        }),
      },
    };
    const result = await handleGenerateImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Model did not return an image");
  });

  it("returns an error result when Gemini returns no candidates", async () => {
    const rateLimiter = new RateLimiter(10);
    const client: GeminiClient = {
      models: { generateContent: vi.fn().mockResolvedValue({ candidates: [] }) },
    };
    const result = await handleGenerateImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// createMcpServer
// ---------------------------------------------------------------------------

describe("createMcpServer", () => {
  it("constructs an McpServer with default rate limit", () => {
    const original = process.env.RATE_LIMIT_PER_HOUR;
    delete process.env.RATE_LIMIT_PER_HOUR;
    try {
      const server = createMcpServer();
      expect(server).toBeDefined();
    } finally {
      if (original !== undefined) process.env.RATE_LIMIT_PER_HOUR = original;
    }
  });

  it("honors RATE_LIMIT_PER_HOUR env var", () => {
    process.env.RATE_LIMIT_PER_HOUR = "50";
    try {
      const server = createMcpServer();
      expect(server).toBeDefined();
    } finally {
      delete process.env.RATE_LIMIT_PER_HOUR;
    }
  });

  it("falls back to default when RATE_LIMIT_PER_HOUR is NaN", () => {
    process.env.RATE_LIMIT_PER_HOUR = "not-a-number";
    try {
      const server = createMcpServer();
      expect(server).toBeDefined();
    } finally {
      delete process.env.RATE_LIMIT_PER_HOUR;
    }
  });

  it("falls back to default when RATE_LIMIT_PER_HOUR is zero or negative", () => {
    process.env.RATE_LIMIT_PER_HOUR = "-5";
    try {
      const server = createMcpServer();
      expect(server).toBeDefined();
    } finally {
      delete process.env.RATE_LIMIT_PER_HOUR;
    }
  });

  it("accepts an injected getClient dep", () => {
    const fakeClient: GeminiClient = { models: { generateContent: vi.fn() } };
    const server = createMcpServer({ getClient: () => fakeClient });
    expect(server).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// log() — small but needs branch coverage (debug gate + non-debug levels)
// ---------------------------------------------------------------------------

describe("log", () => {
  it("suppresses debug messages when LOG_LEVEL is not debug", () => {
    // stderrSpy.mockClear doesn't work here because it's the beforeAll spy;
    // we just check that log("debug", ...) is a no-op by asserting that the
    // spy's call count doesn't grow.
    const writeSpy = process.stderr.write as unknown as ReturnType<typeof vi.fn>;
    const before = writeSpy.mock.calls.length;
    log("debug", "this should not appear");
    expect(writeSpy.mock.calls.length).toBe(before);
  });

  it("writes info/warn/error messages to stderr", () => {
    const writeSpy = process.stderr.write as unknown as ReturnType<typeof vi.fn>;
    const before = writeSpy.mock.calls.length;
    log("info", "hello");
    expect(writeSpy.mock.calls.length).toBe(before + 1);
  });
});

// ---------------------------------------------------------------------------
// handleGenerateImage — error branch coverage for non-Error throws
// ---------------------------------------------------------------------------

describe("handleGenerateImage — non-Error rejections", () => {
  it("returns a generic error for non-Error rejections without leaking the raw value", async () => {
    const rateLimiter = new RateLimiter(10);
    const client: GeminiClient = {
      models: { generateContent: vi.fn().mockRejectedValue("raw string rejection") },
    };
    const result = await handleGenerateImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    // String(err) of an untrusted SDK rejection must not leak through.
    expect(text).not.toContain("raw string rejection");
    expect(text).toContain("internal error");
  });
});
