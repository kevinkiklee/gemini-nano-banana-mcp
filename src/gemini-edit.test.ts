import { describe, it, expect, vi, afterEach } from "vitest";
import { callGeminiEdit } from "./gemini-edit.js";
import { MAX_ATTEMPTS } from "./gemini-retry.js";

describe("callGeminiEdit", () => {
  const defaultInput = {
    base64Data: Buffer.from("fake-image").toString("base64"),
    mimeType: "image/png",
    prompt: "Make the sky blue",
  };
  const defaultOpts = { modelId: "gemini-3-pro-image-preview" };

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
    expect(call.contents[0].inlineData.data).toBe(defaultInput.base64Data);
    expect(call.contents[1].text).toBe("Make the sky blue");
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
