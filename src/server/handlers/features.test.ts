import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { handleGenerateImage } from "../handler.js";
import { handleEditImage } from "./edit.js";
import { handleUpscaleImage } from "./upscale.js";
import { imageResult, MAX_INLINE_BYTES, withSpend } from "./files.js";
import { RateLimiter } from "../../security.js";
import { GenerateImageInput, EditImageInput, UpscaleImageInput } from "../schemas.js";

let stderrSpy: ReturnType<typeof vi.spyOn>;
beforeAll(() => { stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterAll(() => { stderrSpy.mockRestore(); });

let sandbox: string;
beforeEach(() => { sandbox = fs.mkdtempSync(path.join(homedir(), ".nano-feat-test-")); });
afterEach(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

function png(w: number, h: number): Buffer {
  const buf = Buffer.alloc(67);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64");
/** Mock client: generateContent returns `parts`; interactions returns the same images as one model_output step. */
const client = (parts: Array<{ inlineData: { data: string; mimeType: string } }>) => ({
  models: { generateContent: vi.fn().mockResolvedValue({ candidates: [{ content: { parts } }] }) },
  interactions: {
    create: vi.fn().mockResolvedValue({ status: "completed", steps: [{ type: "model_output", content:
      parts.map((p) => ({ type: "image", data: p.inlineData.data, mime_type: p.inlineData.mimeType })) }] }),
  },
});
const pngPart = (b = png(64, 64)) => ({ inlineData: { data: b64(b), mimeType: "image/png" } });
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0].text ?? "";
const write = (name: string, b: Buffer) => { const p = path.join(sandbox, name); fs.writeFileSync(p, b); return p; };

describe("generate_image new options", () => {
  const gen = (o: object) => GenerateImageInput.parse({ prompt: "a red kite", output_dir: sandbox, ...o });

  it("sends background to the API and skips agy under auto", async () => {
    const c = client([pngPart()]);
    const agy = vi.fn();
    const r = await handleGenerateImage(gen({ background: "transparent" }), new RateLimiter(5), () => c, agy);
    expect(agy).not.toHaveBeenCalled();
    expect(text(r)).toContain("(backend: api)");
    expect(c.interactions.create.mock.calls[0][0].response_format.background).toBe("transparent");
  });

  it("sends thinking to the API and skips agy under auto", async () => {
    const c = client([pngPart()]);
    const agy = vi.fn();
    const r = await handleGenerateImage(gen({ thinking: "high" }), new RateLimiter(5), () => c, agy);
    expect(agy).not.toHaveBeenCalled();
    expect(text(r)).toContain("(backend: api)");
    expect(c.models.generateContent.mock.calls[0][0].config.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
  });

  it("counts an SVG-only reply as one billed image", async () => {
    const limiter = new RateLimiter(2);
    const c = client([{ inlineData: { data: b64("<svg/>"), mimeType: "image/svg+xml" } }]);
    await handleGenerateImage(gen({ svg: true, backend: "api" }), limiter, () => c, null);
    expect(limiter.check(2)).not.toBeNull();
  });

  it("withSpend keeps the reserved slots on a local timeout (Google may still bill)", async () => {
    const limiter = new RateLimiter(10);
    await expect(withSpend(limiter, 7, () => Promise.reject(new Error("Gemini API timeout after 300s"))))
      .rejects.toThrow(/timeout/);
    expect(limiter.check(3)).toBeNull();
    expect(limiter.check(4)).not.toBeNull();
  });

  it("refuses svg on backend agy", async () => {
    const r = await handleGenerateImage(gen({ svg: true, backend: "agy" }), new RateLimiter(5), () => client([]), vi.fn());
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^Not supported/);
  });

  it("saves the SVG next to the PNG preview, shows the preview inline, and bills one slot", async () => {
    const c = client([{ inlineData: { data: b64("<svg/>"), mimeType: "image/svg+xml" } }, pngPart()]);
    const limiter = new RateLimiter(2);
    const r = await handleGenerateImage(gen({ svg: true, backend: "api" }), limiter, () => c, null);
    expect(limiter.check(1)).toBeNull();
    expect(limiter.check(2)).not.toBeNull();
    expect(text(r)).toMatch(/\.png \(backend: api\)\nAlso saved: .*-2\.svg$/);
    expect(r.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
  });
});

describe("imageResult inline guard", () => {
  const img = (buffer: Buffer, mimeType = "image/png") => ({ buffer, base64: b64(buffer), mimeType });
  it("inlines a small image", () => {
    expect(imageResult("Saved", ["/a.png"], img(png(1024, 1024))).content).toHaveLength(2);
  });
  it("skips images over 8000 px or 5 MB", () => {
    const wide = imageResult("Saved", ["/a.png"], img(png(8192, 8192)));
    expect(wide.content).toHaveLength(1);
    expect(text(wide)).toContain("Too large to show inline");
    const big = Buffer.concat([png(100, 100), Buffer.alloc(MAX_INLINE_BYTES)]);
    expect(imageResult("Saved", ["/a.png"], img(big)).content).toHaveLength(1);
  });
});

describe("upscale_image", () => {
  it("calls nb3 with task UPSCALE and no prompt, naming the file after the input", async () => {
    const c = client([pngPart(png(4096, 4096))]);
    const params = UpscaleImageInput.parse({ image_path: write("kite.png", png(1024, 1024)), output_dir: sandbox });
    const r = await handleUpscaleImage(params, new RateLimiter(5), () => c);
    const p = c.interactions.create.mock.calls[0][0];
    expect(p.model).toBe("gemini-nano-banana-3");
    expect(p.generation_config).toEqual({ image_config: { task: "upscale" } });
    expect(p.response_format.image_size).toBe("4K");
    expect(p.input.some((i: { type: string }) => i.type === "text")).toBe(false);
    expect(text(r)).toMatch(/kite-4k\.png$/);
  });
});

describe("edit_image mask", () => {
  const edit = (o: object) => EditImageInput.parse({
    image_path: write("in.png", png(100, 100)), prompt: "add a moon", output_dir: sandbox, ...o,
  });
  it("rejects a mask of a different size without calling the API", async () => {
    const c = client([pngPart()]);
    const r = await handleEditImage(edit({ mask_path: write("m.png", png(50, 50)) }), new RateLimiter(5), () => c);
    expect(text(r)).toBe("Mask must be the same size as the input image.");
    expect(c.interactions.create).not.toHaveBeenCalled();
  });
  it("sends base and mask with reference types", async () => {
    const c = client([pngPart()]);
    await handleEditImage(edit({ mask_path: write("m.png", png(100, 100)) }), new RateLimiter(5), () => c);
    const input = c.interactions.create.mock.calls[0][0].input;
    expect(input.map((p: { annotations?: Array<{ reference_type: string }> }) => p.annotations?.[0].reference_type))
      .toEqual(["base_image", "mask", undefined]);
  });
});
