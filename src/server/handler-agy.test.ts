import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { handleGenerateImage } from "./handler.js";
import { createMcpServer, type GenerateImageParams } from "./server.js";
import { RateLimiter } from "../security.js";
import { AgyRateLimitError } from "../agy-throttle.js";
import type { GeminiClient } from "../gemini.js";

let stderrSpy: ReturnType<typeof vi.spyOn>;
beforeAll(() => { stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterAll(() => { stderrSpy.mockRestore(); });

let sandbox: string;
beforeEach(() => { sandbox = fs.mkdtempSync(path.join(homedir(), ".nano-agy-test-")); });
afterEach(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

const params = (o: Partial<GenerateImageParams> = {}): GenerateImageParams => ({
  prompt: "A lighthouse at dusk", model: "pro", aspect_ratio: "16:9", size: "1K",
  google_search: false, output_dir: sandbox, ...o,
});
const apiClient = (): GeminiClient => ({
  models: {
    generateContent: vi.fn().mockResolvedValue({
      candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from("api").toString("base64"), mimeType: "image/png" } }] } }],
    }),
  },
});
const agyOk = vi.fn(async () => ({ buffer: Buffer.from("agy"), base64: Buffer.from("agy").toString("base64"), mimeType: "image/jpeg" }));
const agyFail = vi.fn(async () => { throw new Error("raw agy stderr with secrets"); });
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0].text ?? "";

describe("handleGenerateImage — agy backend", () => {
  it("auto uses agy and skips the API and rate limiter", async () => {
    const client = apiClient();
    const limiter = new RateLimiter(1);
    const r = await handleGenerateImage(params(), limiter, () => client, agyOk);
    expect(text(r)).toMatch(/\.jpe?g \(backend: agy\)$/);
    expect(agyOk).toHaveBeenCalledWith("A lighthouse at dusk", "16:9");
    expect(client.models.generateContent).not.toHaveBeenCalled();
    expect(limiter.check()).toBeNull();
  });
  it("auto falls back to the API when agy fails", async () => {
    const client = apiClient();
    const r = await handleGenerateImage(params(), new RateLimiter(5), () => client, agyFail);
    expect(text(r)).toMatch(/\(backend: api\)$/);
    expect(client.models.generateContent).toHaveBeenCalledOnce();
  });
  it("agy-only returns a safe static error and never calls the API", async () => {
    const client = apiClient();
    const r = await handleGenerateImage(params({ backend: "agy" }), new RateLimiter(5), () => client, agyFail);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("agy image generation failed");
    expect(text(r)).not.toContain("secrets");
    expect(client.models.generateContent).not.toHaveBeenCalled();
  });
  it("agy-only errors when the CLI is unavailable", async () => {
    const r = await handleGenerateImage(params({ backend: "agy" }), new RateLimiter(5), apiClient, null);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("agy backend unavailable");
  });
  it("api skips agy entirely", async () => {
    const spy = vi.fn(async () => ({ buffer: Buffer.from("x"), base64: "eA==", mimeType: "image/jpeg" }));
    const r = await handleGenerateImage(params({ backend: "api" }), new RateLimiter(5), apiClient, spy);
    expect(text(r)).toMatch(/\(backend: api\)$/);
    expect(spy).not.toHaveBeenCalled();
  });
  it("rate limit still applies on the API fallback", async () => {
    const limiter = new RateLimiter(1);
    limiter.record();
    const r = await handleGenerateImage(params(), limiter, apiClient, agyFail);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Rate limit");
  });
  it("auto falls back to the API when agy hits its rate limit", async () => {
    const client = apiClient();
    const agyLimited = vi.fn(async () => { throw new AgyRateLimitError(10, 42); });
    const r = await handleGenerateImage(params(), new RateLimiter(5), () => client, agyLimited);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toMatch(/\(backend: api\)$/);
    expect(client.models.generateContent).toHaveBeenCalledOnce();
  });
  it("agy-only surfaces the agy rate limit error without calling the API", async () => {
    const client = apiClient();
    const agyLimited = vi.fn(async () => { throw new AgyRateLimitError(10, 42); });
    const r = await handleGenerateImage(params({ backend: "agy" }), new RateLimiter(5), () => client, agyLimited);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("agy rate limit reached (10/hour)");
    expect(client.models.generateContent).not.toHaveBeenCalled();
  });
});

describe("createMcpServer — agy wiring", () => {
  it("accepts an injected generator or null", () => {
    expect(createMcpServer({ agy: agyOk })).toBeDefined();
    expect(createMcpServer({ agy: null })).toBeDefined();
  });
  it("auto-detects agy from AGY_BIN unless IMAGE_BACKEND=api", () => {
    const prev = {
      backend: process.env.IMAGE_BACKEND,
      bin: process.env.AGY_BIN,
      limit: process.env.AGY_RATE_LIMIT_PER_HOUR,
    };
    const fakeBin = path.join(sandbox, "agy");
    fs.writeFileSync(fakeBin, "");
    const lastLog = () => String(stderrSpy.mock.calls.at(-1)?.[0]);
    try {
      process.env.AGY_BIN = fakeBin;
      process.env.IMAGE_BACKEND = "auto";
      process.env.AGY_RATE_LIMIT_PER_HOUR = "6";
      createMcpServer();
      expect(lastLog()).toContain("agy: on (6/hour, serial)");
      process.env.IMAGE_BACKEND = "api";
      createMcpServer();
      expect(lastLog()).toContain("agy: off");
      process.env.IMAGE_BACKEND = "auto";
      process.env.AGY_BIN = path.join(sandbox, "missing");
      createMcpServer();
      expect(lastLog()).toContain("agy: off");
    } finally {
      process.env.IMAGE_BACKEND = prev.backend;
      if (prev.bin === undefined) delete process.env.AGY_BIN; else process.env.AGY_BIN = prev.bin;
      if (prev.limit === undefined) delete process.env.AGY_RATE_LIMIT_PER_HOUR; else process.env.AGY_RATE_LIMIT_PER_HOUR = prev.limit;
    }
  });
});
