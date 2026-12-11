import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { handleDecomposeImage } from "./decompose.js";
import { decomposePrompt, DECOMPOSE_MODES } from "../../gemini-decompose.js";
import { callGemini } from "../../gemini.js";
import { RateLimiter } from "../../security.js";
import { DecomposeImageInput } from "../schemas.js";

let stderrSpy: ReturnType<typeof vi.spyOn>;
beforeAll(() => { stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterAll(() => { stderrSpy.mockRestore(); });

let sandbox: string;
beforeEach(() => { sandbox = fs.mkdtempSync(path.join(homedir(), ".nano-decomp-test-")); });
afterEach(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

function png(): Buffer {
  const buf = Buffer.alloc(67);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(64, 16);
  buf.writeUInt32BE(64, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}
const layer = (tag: string) => ({ type: "image", data: Buffer.concat([png(), Buffer.from(tag)]).toString("base64"), mime_type: "image/png" });
const client = (n: number) => ({
  models: { generateContent: vi.fn() },
  interactions: { create: vi.fn().mockResolvedValue({ steps: [
    { type: "thought" },
    { type: "model_output", content: Array.from({ length: n }, (_, i) => layer(`L${i}`)) },
  ] }) },
});
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0].text ?? "";

describe("decompose_image", () => {
  const params = (o: object = {}) => {
    const p = path.join(sandbox, "scene.png");
    fs.writeFileSync(p, png());
    return DecomposeImageInput.parse({ image_path: p, output_dir: sandbox, ...o });
  };

  it("saves every layer, background first, as PNG via nb3 with high thinking", async () => {
    const c = client(4);
    const r = await handleDecomposeImage(params(), new RateLimiter(20), () => c);
    const p = c.interactions.create.mock.calls[0][0];
    expect(p.model).toBe("gemini-nano-banana-3");
    expect(p.response_format).toEqual({ type: "image", image_size: "2K", mime_type: "image/png" });
    expect(p.generation_config).toEqual({ thinking_level: "high" });
    expect(p.input[1].text).toMatch(/back-to-front/);
    expect(text(r)).toMatch(/^Layers saved .*scene-layers\.png\nAlso saved: .*-2\.png, .*-3\.png, .*-4\.png/s);
  });

  it("asks for transparency only in objects mode", async () => {
    const c = client(2);
    await handleDecomposeImage(params({ mode: "objects", subjects: "the mug, the spoon" }), new RateLimiter(20), () => c);
    const p = c.interactions.create.mock.calls[0][0];
    expect(p.response_format.background).toBe("transparent");
    expect(p.input[1].text).toContain("the mug, the spoon");
  });

  it("blocks secrets in subjects before any API call", async () => {
    const c = client(1);
    const r = await handleDecomposeImage(params({ subjects: "AKIAIOSFODNN7EXAMPLE" }), new RateLimiter(5), () => c);
    expect(r.isError).toBe(true);
    expect(c.interactions.create).not.toHaveBeenCalled();
  });

  it("charges the rate limiter one slot per billed output image", async () => {
    const limiter = new RateLimiter(20);
    await handleDecomposeImage(params(), limiter, () => client(4));
    expect(limiter.check(16)).toBeNull();
    expect(limiter.check(17)).toMatch(/^Rate limit reached/);
  });

  it("reserves the worst case (7 for layers) before calling the API", async () => {
    const limiter = new RateLimiter(20);
    limiter.record(14);
    const c = client(2);
    const r = await handleDecomposeImage(params(), limiter, () => c);
    expect(text(r)).toMatch(/^Rate limit reached/);
    expect(c.interactions.create).not.toHaveBeenCalled();
    const maps = client(1);
    await handleDecomposeImage(params({ mode: "depth" }), limiter, () => maps);
    expect(maps.interactions.create).toHaveBeenCalledOnce();
  });

  it("lets only one of two concurrent layer calls through when 7 slots remain", async () => {
    const limiter = new RateLimiter(20);
    limiter.record(13);
    const [a, b] = await Promise.all([
      handleDecomposeImage(params(), limiter, () => client(3)),
      handleDecomposeImage(params(), limiter, () => client(3)),
    ]);
    expect([a, b].filter((r) => r.isError)).toHaveLength(1);
    expect(limiter.check(4)).toBeNull(); // settled to 3 billed, 4 left
    expect(limiter.check(5)).not.toBeNull();
  });

  it("gives slots back when the API call fails", async () => {
    const limiter = new RateLimiter(20);
    const c = { models: { generateContent: vi.fn() }, interactions: { create: vi.fn().mockRejectedValue(new Error("boom")) } };
    const r = await handleDecomposeImage(params(), limiter, () => c);
    expect(r.isError).toBe(true);
    expect(limiter.check(20)).toBeNull();
  });

  it("refuses a mode that needs more slots than the hourly limit, with a clear message", async () => {
    const r = await handleDecomposeImage(params(), new RateLimiter(5), () => client(2));
    expect(text(r)).toContain("more than the 5/hour limit");
  });

  it("caps subjects in the layers and objects prompts", () => {
    expect(decomposePrompt("layers")).toContain("at most 6");
    expect(decomposePrompt("objects")).toContain("at most 6");
  });

  it("has a prompt for every mode", () => {
    for (const m of DECOMPOSE_MODES) expect(decomposePrompt(m).length).toBeGreaterThan(40);
  });
});

describe("thinking", () => {
  const opts = { modelId: "gemini-nano-banana-3", aspectRatio: "1:1", imageSize: "1K", googleSearch: false };
  const ok = { candidates: [{ content: { parts: [{ inlineData: { data: "eA==", mimeType: "image/png" } }] } }] };
  it("sends thinkingConfig on generateContent", async () => {
    const c = { models: { generateContent: vi.fn().mockResolvedValue(ok) } };
    await callGemini("x", { ...opts, thinking: "high" }, c as any);
    expect(c.models.generateContent.mock.calls[0][0].config.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
  });
  it("is nb3 only", async () => {
    const c = { models: { generateContent: vi.fn() } };
    await expect(callGemini("x", { ...opts, modelId: "gemini-3-pro-image", thinking: "low" as any }, c as any))
      .rejects.toThrow(/^Not supported/);
  });
});
