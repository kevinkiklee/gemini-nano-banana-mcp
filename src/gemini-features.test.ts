import { describe, it, expect, vi } from "vitest";
import { assertModelOptions, buildImageConfig, callGemini } from "./gemini.js";
import { extractImages } from "./gemini-response.js";
import { buildInteractionParams, interactionToResponse } from "./gemini-interactions.js";

const NB3 = "gemini-nano-banana-3";
const PRO = "gemini-3-pro-image";
const msgs = { blocked: "blocked", noImage: "no image" };
const part = (mimeType: string, text = "x") => ({ inlineData: { data: Buffer.from(text).toString("base64"), mimeType } });

describe("assertModelOptions", () => {
  it("allows tall/wide ratios on nb3 and flash-2 only", () => {
    expect(() => assertModelOptions(NB3, { aspectRatio: "1:8" })).not.toThrow();
    expect(() => assertModelOptions("gemini-3.1-flash-image", { aspectRatio: "4:1" })).not.toThrow();
    expect(() => assertModelOptions(PRO, { aspectRatio: "8:1" })).toThrow(/^Not supported/);
    expect(() => assertModelOptions(PRO, { aspectRatio: "16:9" })).not.toThrow();
  });
  it("limits background and svg to nb3, and svg to no google_search", () => {
    expect(() => assertModelOptions(PRO, { background: "transparent" })).toThrow(/^Not supported/);
    expect(() => assertModelOptions(PRO, { background: "auto" })).not.toThrow();
    expect(() => assertModelOptions(PRO, { svg: true })).toThrow(/^Not supported/);
    expect(() => assertModelOptions(NB3, { svg: true, googleSearch: true })).toThrow(/google_search/);
    expect(() => assertModelOptions(NB3, { svg: true, background: "transparent" })).not.toThrow();
  });
});

describe("buildImageConfig", () => {
  it("never carries Interactions-only fields (generateContent 400s on them)", () => {
    const base = { modelId: NB3, aspectRatio: "1:1", imageSize: "2K", googleSearch: false };
    expect(buildImageConfig({ ...base, background: "transparent", svg: true })).toEqual({ aspectRatio: "1:1", imageSize: "2K" });
  });
});

describe("buildInteractionParams", () => {
  it("puts a text-only prompt in input, format fields in response_format, svg in generation_config", () => {
    expect(buildInteractionParams({
      model: NB3, prompt: "a kite", aspectRatio: "4:1", imageSize: "2K", background: "transparent", task: "svg_layering",
    })).toEqual({
      model: NB3, store: false, input: "a kite",
      response_format: { type: "image", aspect_ratio: "4:1", image_size: "2K", background: "transparent" },
      generation_config: { image_config: { task: "svg_layering" } },
    });
  });
  it("adds google_search as a tool", () => {
    expect(buildInteractionParams({ model: NB3, prompt: "x", googleSearch: true }).tools).toEqual([{ type: "google_search" }]);
  });
});

describe("interactionToResponse", () => {
  it("keeps model_output images and text, skips thoughts", () => {
    const r = interactionToResponse({ steps: [
      { type: "thought" },
      { type: "model_output", content: [{ type: "image", data: "c3Zn", mime_type: "image/svg+xml" }] },
      { type: "model_output", content: [{ type: "image", data: "cG5n", mime_type: "image/png" }, { type: "text", text: "hi" }] },
    ] });
    expect(r.candidates?.[0].content?.parts).toEqual([
      { inlineData: { data: "c3Zn", mimeType: "image/svg+xml" } },
      { inlineData: { data: "cG5n", mimeType: "image/png" } },
      { text: "hi" },
    ]);
  });
  it("returns no candidates when there is no output", () => {
    expect(interactionToResponse({ status: "failed" })).toEqual({ candidates: [] });
  });
});

describe("callGemini routing", () => {
  const opts = { modelId: NB3, aspectRatio: "1:1", imageSize: "1K", googleSearch: false };
  const client = () => ({
    models: { generateContent: vi.fn() },
    interactions: { create: vi.fn().mockResolvedValue({ steps: [{ type: "model_output", content: [
      { type: "image", data: "c3Zn", mime_type: "image/svg+xml" }, { type: "image", data: "cG5n", mime_type: "image/png" },
    ] }] }) },
  });
  it("sends svg through Interactions and returns the PNG preview with the SVG as an extra", async () => {
    const c = client();
    const r = await callGemini("a kite", { ...opts, svg: true }, c as any);
    expect(c.models.generateContent).not.toHaveBeenCalled();
    expect(c.interactions.create.mock.calls[0][0].input).toBe("Image description: a kite");
    expect(r.mimeType).toBe("image/png");
    expect(r.extras?.[0].mimeType).toBe("image/svg+xml");
  });
  it("throws a static error when the client lacks Interactions", async () => {
    const c = { models: { generateContent: vi.fn() } };
    await expect(callGemini("x", { ...opts, background: "transparent" }, c as any)).rejects.toThrow(/^Not supported/);
  });
});

describe("extractImages", () => {
  it("puts the PNG preview first and the SVG in extras", () => {
    const r = extractImages({ candidates: [{ content: { parts: [part("image/svg+xml", "<svg/>"), part("image/png")] } }] }, msgs, () => {});
    expect(r.mimeType).toBe("image/png");
    expect(r.extras?.map((e) => e.mimeType)).toEqual(["image/svg+xml"]);
  });
  it("returns every layer, first one primary", () => {
    const parts = [part("image/png", "a"), part("image/png", "b"), part("image/png", "c")];
    const r = extractImages({ candidates: [{ content: { parts } }] }, msgs, () => {});
    expect(r.buffer.toString()).toBe("a");
    expect(r.extras).toHaveLength(2);
  });
  it("has no extras for a single image", () => {
    const r = extractImages({ candidates: [{ content: { parts: [part("image/jpeg")] } }] }, msgs, () => {});
    expect(r.extras).toBeUndefined();
  });
});

describe("callGemini option guard", () => {
  it("rejects before any API call", async () => {
    const client = { models: { generateContent: vi.fn() } };
    const opts = { modelId: PRO, aspectRatio: "1:1", imageSize: "1K", googleSearch: false, svg: true };
    await expect(callGemini("x", opts, client as any)).rejects.toThrow(/^Not supported/);
    expect(client.models.generateContent).not.toHaveBeenCalled();
  });
});
