import { describe, it, expect, vi, afterEach } from "vitest";
import { callGeminiEdit } from "./gemini-edit.js";
import { MAX_ATTEMPTS } from "./gemini-retry.js";

describe("callGeminiEdit", () => {
  const defaultInput = {
    images: [{ base64Data: Buffer.from("fake-image").toString("base64"), mimeType: "image/png" }],
    prompt: "Make the sky blue",
  };
  const defaultOpts = { modelId: "gemini-3-pro-image" };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns buffer and mimeType on success", async () => {
    const fakeBase64 = Buffer.from("edited-data").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    const result = await callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    expect(result.buffer).toBeInstanceOf(Buffer);
    expect(result.base64).toBe(fakeBase64);
    expect(result.mimeType).toBe("image/png");
  });

  it("sends multi-part contents [inlineData, text]", async () => {
    const fakeBase64 = Buffer.from("edited").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.contents).toHaveLength(2);
    expect(call.contents[0].inlineData.mimeType).toBe("image/png");
    expect(call.contents[0].inlineData.data).toBe(defaultInput.images[0].base64Data);
    expect(call.contents[0].imageMetadata).toBeUndefined();
    expect(call.contents[1].text).toBe("Make the sky blue");
  });

  const okClient = () => ({
    models: { generateContent: vi.fn() },
    interactions: {
      create: vi.fn().mockResolvedValue({
        status: "completed",
        steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "image", data: "ZWQ=", mime_type: "image/png" }] }],
      }),
    },
  });
  const nb3 = { modelId: "gemini-nano-banana-3" };

  it("sends a masked edit through the Interactions API with reference types", async () => {
    const client = okClient();
    const images = [
      { base64Data: "YmFzZQ==", mimeType: "image/png", role: "base" as const },
      { base64Data: "bWFzaw==", mimeType: "image/png", role: "mask" as const },
    ];
    const r = await callGeminiEdit({ images, prompt: "add a moon" }, nb3, client as any);
    expect(r.base64).toBe("ZWQ=");
    expect(client.models.generateContent).not.toHaveBeenCalled();
    const p = client.interactions.create.mock.calls[0][0];
    expect(p.store).toBe(false);
    expect(p.input[0].annotations).toEqual([{ type: "image_metadata", reference_type: "base_image" }]);
    expect(p.input[1].annotations).toEqual([{ type: "image_metadata", reference_type: "mask" }]);
    expect(p.input[2]).toEqual({ type: "text", text: "add a moon" });
  });

  it("upscales with task upscale, the size in response_format and no text", async () => {
    const client = okClient();
    await callGeminiEdit({ images: defaultInput.images }, { ...nb3, imageSize: "4K", upscale: true }, client as any);
    const p = client.interactions.create.mock.calls[0][0];
    expect(p.input).toHaveLength(1);
    expect(p.generation_config).toEqual({ image_config: { task: "upscale" } });
    expect(p.response_format).toEqual({ type: "image", image_size: "4K" });
  });

  it("refuses masks, upscaling and background on non-nb3 models before calling the API", async () => {
    const client = okClient();
    await expect(callGeminiEdit({ images: defaultInput.images }, { ...defaultOpts, upscale: true }, client as any))
      .rejects.toThrow(/^Not supported/);
    await expect(callGeminiEdit(defaultInput, { ...defaultOpts, background: "transparent" }, client as any))
      .rejects.toThrow(/^Not supported/);
    expect(client.interactions.create).not.toHaveBeenCalled();
  });

  it("sends background in response_format; auto keeps the plain generateContent path", async () => {
    const client = okClient();
    await callGeminiEdit(defaultInput, { ...nb3, background: "transparent" }, client as any);
    expect(client.interactions.create.mock.calls[0][0].response_format.background).toBe("transparent");
    client.models.generateContent.mockResolvedValue({
      candidates: [{ content: { parts: [{ inlineData: { data: "ZWQ=", mimeType: "image/png" } }] } }],
    });
    await callGeminiEdit(defaultInput, { ...nb3, background: "auto" }, client as any);
    expect(client.models.generateContent).toHaveBeenCalledOnce();
  });

  it("includes responseModalities in config", async () => {
    const fakeBase64 = Buffer.from("edited").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.config.responseModalities).toEqual(["IMAGE", "TEXT"]);
  });

  it("passes imageSize in imageConfig when provided", async () => {
    const fakeBase64 = Buffer.from("edited").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGeminiEdit(defaultInput, { ...defaultOpts, imageSize: "2K" }, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.config.imageConfig).toEqual({ imageSize: "2K" });
  });

  it("omits imageConfig when imageSize is not provided", async () => {
    const fakeBase64 = Buffer.from("edited").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.config.imageConfig).toBeUndefined();
  });

  it("throws on empty candidates (safety filter)", async () => {
    const mockClient = {
      models: { generateContent: vi.fn().mockResolvedValue({ candidates: [] }) },
    };
    await expect(callGeminiEdit(defaultInput, defaultOpts, mockClient as any))
      .rejects.toThrow("blocked");
  });

  it("throws when model returns text instead of image and quarantines it", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ text: "I cannot edit that." }] } }],
        }),
      },
    };
    const log = vi.fn();
    await expect(callGeminiEdit(defaultInput, defaultOpts, mockClient as any, log))
      .rejects.toThrow("Model did not return an edited image");
    expect(log).toHaveBeenCalledWith("warn", "Model returned text instead of image");
  });

  it("defaults mimeType to image/png when Gemini omits it", async () => {
    const fakeBase64 = Buffer.from("edited").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64 } }] } }],
        }),
      },
    };
    const result = await callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    expect(result.mimeType).toBe("image/png");
  });

  it("throws on missing inlineData.data", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png" } }] } }],
        }),
      },
    };
    await expect(callGeminiEdit(defaultInput, defaultOpts, mockClient as any))
      .rejects.toThrow("No image data");
  });

  it("retries on transient 503 then succeeds", async () => {
    vi.useFakeTimers();
    const fakeBase64 = Buffer.from("edited").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn()
          .mockRejectedValueOnce(Object.assign(new Error("Service Unavailable"), { status: 503 }))
          .mockResolvedValueOnce({
            candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
          }),
      },
    };
    const promise = callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;
    expect(result.buffer).toBeInstanceOf(Buffer);
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(2);
  });

  it("surfaces overloaded message after exhausting retries on 503", async () => {
    vi.useFakeTimers();
    const err = Object.assign(new Error("503"), { status: 503 });
    const mockClient = { models: { generateContent: vi.fn().mockRejectedValue(err) } };
    const promise = callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(promise).rejects.toThrow(/overloaded/);
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it("times out after 60 seconds when the request hangs", async () => {
    vi.useFakeTimers();
    const mockClient = {
      models: { generateContent: vi.fn().mockReturnValue(new Promise(() => {})) },
    };
    const promise = callGeminiEdit(defaultInput, defaultOpts, mockClient as any);
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(promise).rejects.toThrow(/timeout after 60s/);
  });

  it("does not retry on 400 errors", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockRejectedValue(Object.assign(new Error("Bad Request"), { status: 400 })),
      },
    };
    await expect(callGeminiEdit(defaultInput, defaultOpts, mockClient as any))
      .rejects.toThrow("Bad Request");
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(1);
  });
});
