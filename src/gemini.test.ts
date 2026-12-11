import { describe, it, expect, vi, afterEach } from "vitest";
import {
  MODEL_MAP, MODEL_KEYS, MAX_ATTEMPTS, backoffDelayMs, callGemini, isTransientError, getClient, resetClient,
  fitImageSize, timeoutMsFor,
} from "./gemini.js";

describe("MODEL_MAP", () => {
  it("maps 'nb3' to gemini-nano-banana-3", () => {
    expect(MODEL_MAP.nb3).toBe("gemini-nano-banana-3");
  });
  it("maps 'pro' to gemini-3-pro-image", () => {
    expect(MODEL_MAP.pro).toBe("gemini-3-pro-image");
  });
  it("maps 'flash' to gemini-2.5-flash-image", () => {
    expect(MODEL_MAP.flash).toBe("gemini-2.5-flash-image");
  });
  it("maps 'flash-2' to gemini-3.1-flash-image", () => {
    expect(MODEL_MAP["flash-2"]).toBe("gemini-3.1-flash-image");
  });
  it("uses no shut-down preview IDs", () => {
    for (const id of Object.values(MODEL_MAP)) expect(id).not.toMatch(/preview/);
  });
});

describe("fitImageSize", () => {
  it("passes 8K through on nb3 and clamps it to 4K on pro and flash-2", () => {
    expect(fitImageSize("gemini-nano-banana-3", "8K")).toBe("8K");
    expect(fitImageSize("gemini-3-pro-image", "8K")).toBe("4K");
    expect(fitImageSize("gemini-3.1-flash-image", "8K")).toBe("4K");
  });
  it("lifts 512 to 1K on nb3 and pro, keeps it on flash-2", () => {
    expect(fitImageSize("gemini-nano-banana-3", "512")).toBe("1K");
    expect(fitImageSize("gemini-3-pro-image", "512")).toBe("1K");
    expect(fitImageSize("gemini-3.1-flash-image", "512")).toBe("512");
  });
  it("omits imageSize for models without size control", () => {
    expect(fitImageSize("gemini-2.5-flash-image", "2K")).toBeUndefined();
  });
});

describe("timeoutMsFor", () => {
  it("gives 4K and 8K a longer timeout", () => {
    expect(timeoutMsFor("1K")).toBe(60_000);
    expect(timeoutMsFor(undefined)).toBe(60_000);
    expect(timeoutMsFor("4K")).toBe(180_000);
    expect(timeoutMsFor("8K")).toBe(180_000);
  });
});

describe("MODEL_KEYS", () => {
  it("stays in sync with MODEL_MAP — the Zod schema in server.ts derives from this", () => {
    expect(MODEL_KEYS).toEqual(Object.keys(MODEL_MAP));
    expect(MODEL_KEYS.length).toBeGreaterThan(0);
  });
});

describe("callGemini", () => {
  const defaultOpts = { modelId: "gemini-3-pro-image", aspectRatio: "1:1", imageSize: "1K", googleSearch: false };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns buffer and mimeType on success", async () => {
    const fakeBase64 = Buffer.from("fake-image-data").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    const result = await callGemini("A beautiful sunset", defaultOpts, mockClient as any);
    expect(result.buffer).toBeInstanceOf(Buffer);
    expect(result.base64).toBe(fakeBase64);
    expect(result.mimeType).toBe("image/png");
    expect(mockClient.models.generateContent).toHaveBeenCalledOnce();
  });

  it("throws on empty candidates (content blocked)", async () => {
    const mockClient = {
      models: { generateContent: vi.fn().mockResolvedValue({ candidates: [] }) },
    };
    await expect(callGemini("bad prompt", defaultOpts, mockClient as any)).rejects.toThrow("blocked");
  });

  it("throws a generic error on model decline and quarantines the raw text", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ text: "I cannot generate that image." }] } }],
        }),
      },
    };
    const log = vi.fn();
    await expect(callGemini("bad prompt", defaultOpts, mockClient as any, log))
      .rejects.toThrow("Model did not return an image");
    expect(log).toHaveBeenCalledWith("warn", "Model returned text instead of image");
    expect(log).toHaveBeenCalledWith("debug", expect.stringContaining("Quarantined model text:"));
  });

  it("prepends 'Image description: ' to the prompt sent to Gemini", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("a banana in space", defaultOpts, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.contents).toBe("Image description: a banana in space");
  });

  it("omits imageSize when the model is gemini-2.5-flash-image", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("test", { ...defaultOpts, modelId: "gemini-2.5-flash-image" }, mockClient as any);
    const cfg = mockClient.models.generateContent.mock.calls[0][0].config.imageConfig;
    expect(cfg.aspectRatio).toBe("1:1");
    expect(cfg.imageSize).toBeUndefined();
  });

  it("includes imageSize on gemini-3 image models", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("test", defaultOpts, mockClient as any);
    const cfg = mockClient.models.generateContent.mock.calls[0][0].config.imageConfig;
    expect(cfg.imageSize).toBe("1K");
  });

  it("falls back to 1K when 512 is requested on gemini-3-pro-image", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("test", { ...defaultOpts, imageSize: "512" }, mockClient as any);
    const cfg = mockClient.models.generateContent.mock.calls[0][0].config.imageConfig;
    expect(cfg.imageSize).toBe("1K");
  });

  it("allows 512 on gemini-3.1-flash-image", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("test", { ...defaultOpts, modelId: "gemini-3.1-flash-image", imageSize: "512" }, mockClient as any);
    const cfg = mockClient.models.generateContent.mock.calls[0][0].config.imageConfig;
    expect(cfg.imageSize).toBe("512");
  });

  it("sends 8K to gemini-nano-banana-3", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("test", { ...defaultOpts, modelId: "gemini-nano-banana-3", imageSize: "8K" }, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.model).toBe("gemini-nano-banana-3");
    expect(call.config.imageConfig.imageSize).toBe("8K");
  });

  it("surfaces a friendly overloaded message after exhausting retries on 503", async () => {
    vi.useFakeTimers();
    const err = Object.assign(new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}'), { status: 503 });
    const mockClient = { models: { generateContent: vi.fn().mockRejectedValue(err) } };
    const promise = callGemini("test", defaultOpts, mockClient as any);
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(promise).rejects.toThrow(/overloaded.*flash-2/s);
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it("retries on transient 503 then succeeds (fake timers)", async () => {
    vi.useFakeTimers();
    const fakeBase64 = Buffer.from("fake-image-data").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn()
          .mockRejectedValueOnce(Object.assign(new Error("Service Unavailable"), { status: 503 }))
          .mockResolvedValueOnce({
            candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
          }),
      },
    };
    const promise = callGemini("A sunset", defaultOpts, mockClient as any);
    // Backoff before attempt 2 is jittered up to 2s. Advancing the worst case
    // is sufficient regardless of the jitter draw.
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;
    expect(result.buffer).toBeInstanceOf(Buffer);
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(2);
  });

  it("exhausts MAX_ATTEMPTS on persistent 429 then surfaces the last error", async () => {
    vi.useFakeTimers();
    const err = Object.assign(new Error("Too Many Requests"), { status: 429 });
    const mockClient = {
      models: { generateContent: vi.fn().mockRejectedValue(err) },
    };
    const promise = callGemini("A sunset", defaultOpts, mockClient as any);
    promise.catch(() => {});
    // Worst-case total backoff = 2+4+8+16+32 = 62s. Advance past it.
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(promise).rejects.toThrow("Too Many Requests");
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it("times out after 60 seconds when the request hangs", async () => {
    vi.useFakeTimers();
    const mockClient = {
      models: {
        generateContent: vi.fn().mockReturnValue(new Promise(() => {})),
      },
    };
    const promise = callGemini("hang", defaultOpts, mockClient as any);
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(promise).rejects.toThrow(/timeout after 60s/);
  });

  it("passes googleSearch tool config when enabled", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("test", { ...defaultOpts, googleSearch: true }, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.config.tools).toEqual([{ googleSearch: {} }]);
  });

  it("omits tools field when googleSearch is disabled", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    await callGemini("test", defaultOpts, mockClient as any);
    const call = mockClient.models.generateContent.mock.calls[0][0];
    expect(call.config.tools).toBeUndefined();
  });

  it("defaults mimeType to image/png when Gemini omits it", async () => {
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64 } }] } }],
        }),
      },
    };
    const result = await callGemini("test", defaultOpts, mockClient as any);
    expect(result.mimeType).toBe("image/png");
  });

  it("throws when inlineData is present but data is missing", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png" } }] } }],
        }),
      },
    };
    await expect(callGemini("test", defaultOpts, mockClient as any))
      .rejects.toThrow("No image data");
  });

  it("throws when candidates[0].content is missing", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{}],
        }),
      },
    };
    await expect(callGemini("test", defaultOpts, mockClient as any))
      .rejects.toThrow("No content");
  });

  it("does not retry on 400 errors", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockRejectedValue(Object.assign(new Error("Bad Request"), { status: 400 })),
      },
    };
    await expect(callGemini("bad", defaultOpts, mockClient as any)).rejects.toThrow("Bad Request");
    expect(mockClient.models.generateContent).toHaveBeenCalledTimes(1);
  });

  it("throws on null candidates", async () => {
    const mockClient = {
      models: { generateContent: vi.fn().mockResolvedValue({ candidates: null }) },
    };
    await expect(callGemini("test", defaultOpts, mockClient as any)).rejects.toThrow("blocked");
  });

  it("throws on missing content parts", async () => {
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [] } }],
        }),
      },
    };
    await expect(callGemini("test", defaultOpts, mockClient as any)).rejects.toThrow("No content");
  });

  it("uses the default no-op logger when none is passed (success path)", async () => {
    // Exercises the default-parameter branch; no assertions beyond it not throwing.
    const fakeBase64 = Buffer.from("fake").toString("base64");
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ inlineData: { data: fakeBase64, mimeType: "image/png" } }] } }],
        }),
      },
    };
    const result = await callGemini("test", defaultOpts, mockClient as any);
    expect(result.buffer).toBeInstanceOf(Buffer);
  });

  it("uses the default no-op logger when none is passed (text-quarantine path)", async () => {
    // Forces a code path that actually invokes the logger (via quarantineModelText)
    // so the default `() => {}` is exercised in function coverage.
    const mockClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ text: "I cannot." }] } }],
        }),
      },
    };
    await expect(callGemini("test", defaultOpts, mockClient as any))
      .rejects.toThrow("Model did not return an image");
  });

  it("throws a fallback error when the SDK resolves with an undefined response", async () => {
    // Pathological mock — covers the defensive `if (!response)` guard so a
    // refactor that drops the null check can't silently let `undefined` flow
    // into the destructuring of `candidates`.
    const mockClient = {
      models: { generateContent: vi.fn().mockResolvedValue(undefined) },
    };
    await expect(callGemini("test", defaultOpts, mockClient as any))
      .rejects.toThrow("Gemini API failed without response");
  });
});

describe("getClient", () => {
  it("returns a GoogleGenAI instance when GEMINI_API_KEY is set", () => {
    const original = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key-xyz";
    try {
      const client = getClient();
      expect(client).toBeDefined();
      expect(typeof (client as unknown as { models: { generateContent: unknown } }).models.generateContent).toBe("function");
    } finally {
      if (original === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = original;
    }
  });

  it("returns the same instance on repeated calls (singleton)", () => {
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "test-key-xyz";
    const a = getClient();
    const b = getClient();
    expect(a).toBe(b);
  });

  it("throws when GEMINI_API_KEY is not set", () => {
    const original = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    resetClient();
    try {
      expect(() => getClient()).toThrow("GEMINI_API_KEY environment variable is not set");
    } finally {
      if (original !== undefined) process.env.GEMINI_API_KEY = original;
      resetClient();
    }
  });

  it("resetClient clears the singleton so a new instance is created", () => {
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "test-key-xyz";
    const a = getClient();
    resetClient();
    const b = getClient();
    expect(a).not.toBe(b);
  });
});

describe("isTransientError", () => {
  it("returns true for 429 errors", () => {
    const err = Object.assign(new Error("Too Many Requests"), { status: 429 });
    expect(isTransientError(err)).toBe(true);
  });
  it("returns true for 503 errors", () => {
    const err = Object.assign(new Error("Service Unavailable"), { status: 503 });
    expect(isTransientError(err)).toBe(true);
  });
  it("returns false for 400 errors", () => {
    const err = Object.assign(new Error("Bad Request"), { status: 400 });
    expect(isTransientError(err)).toBe(false);
  });
  it("returns true for TypeError (network errors)", () => {
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
  });
  it("returns false for generic errors without status", () => {
    expect(isTransientError(new Error("something broke"))).toBe(false);
  });
  it("returns false for non-error values", () => {
    expect(isTransientError("string error")).toBe(false);
    expect(isTransientError(null)).toBe(false);
  });
  it("returns true when only the error message references 503 / UNAVAILABLE", () => {
    // Some SDK paths wrap upstream JSON without copying status to the Error.
    expect(isTransientError(new Error("Service code: 503"))).toBe(true);
    expect(isTransientError(new Error('{"code":"UNAVAILABLE"}'))).toBe(true);
  });
});

describe("backoffDelayMs", () => {
  it("returns 0 for non-retry attempt indices", () => {
    expect(backoffDelayMs(0)).toBe(0);
    expect(backoffDelayMs(MAX_ATTEMPTS)).toBe(0);
  });
  it("caps each retry below its exponential ceiling (full jitter)", () => {
    // With rand → 1 we hit the cap (Math.floor pulls it back inside the bound).
    const caps = [2_000, 4_000, 8_000, 16_000, 32_000];
    for (let i = 1; i <= caps.length; i++) {
      expect(backoffDelayMs(i, () => 0.999_999)).toBeLessThan(caps[i - 1]);
      expect(backoffDelayMs(i, () => 0)).toBe(0);
    }
  });
  it("scales geometrically as attempts increase", () => {
    // rand → 0.5 picks the midpoint of each window; midpoints double each step.
    const mid = (n: number) => backoffDelayMs(n, () => 0.5);
    expect(mid(2) / mid(1)).toBeCloseTo(2, 0);
    expect(mid(3) / mid(2)).toBeCloseTo(2, 0);
    expect(mid(5) / mid(4)).toBeCloseTo(2, 0);
  });
});
