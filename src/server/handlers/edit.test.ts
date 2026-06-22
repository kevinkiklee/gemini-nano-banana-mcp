import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { homedir } from "node:os";
import { handleEditImage } from "./edit.js";
import { RateLimiter } from "../../security.js";
import type { GeminiClient } from "../../gemini.js";
import type { EditImageParams } from "../server.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

let stderrSpy: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterAll(() => {
  stderrSpy.mockRestore();
});

let sandbox: string;
let inputImagePath: string;

/** Minimal valid PNG (1x1 pixel) for test inputs */
function makePngBuffer(): Buffer {
  // Minimal valid PNG that passes detectMimeType + getImageDimensions
  const buf = Buffer.alloc(67);
  // PNG signature
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  sig.copy(buf, 0);
  // IHDR chunk: length=13
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(100, 16); // width
  buf.writeUInt32BE(100, 20); // height
  buf[24] = 8; // bit depth
  buf[25] = 2; // color type (RGB)
  return buf;
}

beforeEach(async () => {
  sandbox = fs.mkdtempSync(path.join(homedir(), ".nano-edit-test-"));
  // Write a test input image
  inputImagePath = path.join(sandbox, "test-input.png");
  await fsp.writeFile(inputImagePath, makePngBuffer());
});

afterEach(() => {
  if (sandbox && fs.existsSync(sandbox)) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

function makeParams(overrides: Partial<EditImageParams> = {}): EditImageParams {
  return {
    image_path: inputImagePath,
    prompt: "Make the sky more blue",
    model: "pro",
    size: undefined,
    output_dir: sandbox,
    filename: undefined,
    ...overrides,
  };
}

function makeOkClient(base64 = Buffer.from("edited-image-data").toString("base64")): GeminiClient {
  return {
    models: {
      generateContent: vi.fn().mockResolvedValue({
        candidates: [{ content: { parts: [{ inlineData: { data: base64, mimeType: "image/png" } }] } }],
      }),
    },
  };
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("handleEditImage — happy path", () => {
  it("reads input image, calls Gemini, and saves the edited image", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    const result = await handleEditImage(makeParams(), rateLimiter, () => client);

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });

    // Verify file was saved
    const textEntry = result.content[0] as { type: "text"; text: string };
    expect(textEntry.text).toMatch(/^Edited image saved to: /);
    const savedPath = textEntry.text.replace("Edited image saved to: ", "");
    const stat = await fsp.stat(savedPath);
    expect(stat.isFile()).toBe(true);
  });

  it("sends inline image data + prompt to Gemini", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    await handleEditImage(makeParams(), rateLimiter, () => client);

    const call = (client.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // Contents should be [inlineData, text]
    expect(call.contents).toHaveLength(2);
    expect(call.contents[0].inlineData.mimeType).toBe("image/png");
    expect(call.contents[0].inlineData.data).toBeDefined();
    expect(call.contents[1].text).toBe("Make the sky more blue");
  });

  it("uses responseModalities: ['IMAGE', 'TEXT'] in the config", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    await handleEditImage(makeParams(), rateLimiter, () => client);

    const call = (client.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.config.responseModalities).toEqual(["IMAGE", "TEXT"]);
  });

  it("auto-detects image size from dimensions when size is not specified", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    await handleEditImage(makeParams(), rateLimiter, () => client);

    const call = (client.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // 100x100 PNG → should map to "1K"
    expect(call.config.imageConfig).toEqual({ imageSize: "1K" });
  });

  it("uses explicit size override when provided", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    await handleEditImage(makeParams({ size: "4K" }), rateLimiter, () => client);

    const call = (client.models.generateContent as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.config.imageConfig).toEqual({ imageSize: "4K" });
  });

  it("creates date-bucketed output directory", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(makeParams(), rateLimiter, () => makeOkClient());
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/\/\d{4}\/\d{2}\/\d{2}\//);
  });

  it("uses a custom filename when provided", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(
      makeParams({ filename: "my-edit" }),
      rateLimiter,
      () => makeOkClient(),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("my-edit.png");
  });

  it("records a rate-limit slot only on success", async () => {
    const rateLimiter = new RateLimiter(2);
    await handleEditImage(makeParams(), rateLimiter, () => makeOkClient());
    await handleEditImage(makeParams(), rateLimiter, () => makeOkClient());
    const third = await handleEditImage(makeParams(), rateLimiter, () => makeOkClient());
    expect(third.isError).toBe(true);
    expect((third.content[0] as { text: string }).text).toContain("Rate limit");
  });
});

// ---------------------------------------------------------------------------
// Guards and error paths
// ---------------------------------------------------------------------------

describe("handleEditImage — guards", () => {
  it("blocks a prompt containing a secret", async () => {
    const rateLimiter = new RateLimiter(10);
    const client = makeOkClient();
    const result = await handleEditImage(
      makeParams({ prompt: "Edit with sk-test1234567890" }),
      rateLimiter,
      () => client,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Prompt blocked");
    expect((client.models.generateContent as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("rejects when rate limit is exhausted", async () => {
    const rateLimiter = new RateLimiter(1);
    rateLimiter.record();
    const client = makeOkClient();
    const result = await handleEditImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
    expect((client.models.generateContent as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("rejects image_path outside $HOME", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(
      makeParams({ image_path: "/etc/passwd" }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("must be within $HOME");
  });

  it("rejects output_dir outside $HOME", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(
      makeParams({ output_dir: "/tmp/evil" }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/within \$HOME|must be within/);
  });

  it("rejects non-existent image file", async () => {
    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(
      makeParams({ image_path: path.join(sandbox, "nonexistent.png") }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
  });

  it("rejects image file exceeding 20 MB", async () => {
    const largePath = path.join(sandbox, "large.png");
    // Write a 21 MB file with PNG header
    const header = makePngBuffer();
    const large = Buffer.alloc(21 * 1024 * 1024);
    header.copy(large, 0);
    await fsp.writeFile(largePath, large);

    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(
      makeParams({ image_path: largePath }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("20 MB");
  });

  it("rejects unsupported image format", async () => {
    const tiffPath = path.join(sandbox, "test.tiff");
    await fsp.writeFile(tiffPath, Buffer.from("II*\x00" + "\x00".repeat(50)));

    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(
      makeParams({ image_path: tiffPath }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Unsupported image format");
  });

  it("rejects a directory path as image_path", async () => {
    const dirPath = path.join(sandbox, "subdir");
    await fsp.mkdir(dirPath);

    const rateLimiter = new RateLimiter(10);
    const result = await handleEditImage(
      makeParams({ image_path: dirPath }),
      rateLimiter,
      () => makeOkClient(),
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("not a file");
  });

  it("returns a generic error for unknown SDK failures", async () => {
    const rateLimiter = new RateLimiter(10);
    const client: GeminiClient = {
      models: { generateContent: vi.fn().mockRejectedValue(new Error("upstream explosion")) },
    };
    const result = await handleEditImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain("upstream explosion");
    expect(text).toContain("internal error");
  });

  it("passes through known-safe error messages", async () => {
    const rateLimiter = new RateLimiter(10);
    const client: GeminiClient = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ content: { parts: [{ text: "Cannot edit that." }] } }],
        }),
      },
    };
    const result = await handleEditImage(makeParams(), rateLimiter, () => client);
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Model did not return an edited image");
  });
});
