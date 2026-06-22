import { describe, it, expect } from "vitest";
import {
  getImageDimensions, dimensionsToSizeKey, isAllowedMimeType, detectMimeType,
} from "./image-meta.js";

// ---------------------------------------------------------------------------
// Minimal valid image buffers for testing header parsing
// ---------------------------------------------------------------------------

/** Minimal 1x1 PNG (IHDR: width=1, height=1) */
function makePngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  // PNG magic
  buf[0] = 0x89; buf[1] = 0x50; buf[2] = 0x4e; buf[3] = 0x47;
  buf[4] = 0x0d; buf[5] = 0x0a; buf[6] = 0x1a; buf[7] = 0x0a;
  // IHDR chunk length (13 bytes)
  buf.writeUInt32BE(13, 8);
  // "IHDR"
  buf[12] = 0x49; buf[13] = 0x48; buf[14] = 0x44; buf[15] = 0x52;
  // width and height
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

/** Minimal JPEG with SOF0 marker */
function makeJpegBuffer(width: number, height: number): Buffer {
  // SOI + APP0 (minimal, 4 bytes segment) + SOF0
  const buf = Buffer.alloc(20);
  buf[0] = 0xff; buf[1] = 0xd8; // SOI
  // SOF0 marker directly at offset 2
  buf[2] = 0xff; buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4); // segment length (11 bytes)
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

/** Minimal WebP VP8X buffer */
function makeWebpVP8XBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4); // file size - 8
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16); // chunk size
  buf[20] = 0; // flags
  // canvas width - 1 (3 bytes LE)
  const w = width - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  // canvas height - 1 (3 bytes LE)
  const h = height - 1;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

// ---------------------------------------------------------------------------
// getImageDimensions
// ---------------------------------------------------------------------------

describe("getImageDimensions", () => {
  it("parses PNG dimensions", () => {
    const dims = getImageDimensions(makePngBuffer(1920, 1080));
    expect(dims).toEqual({ width: 1920, height: 1080 });
  });

  it("parses JPEG dimensions from SOF0", () => {
    const dims = getImageDimensions(makeJpegBuffer(800, 600));
    expect(dims).toEqual({ width: 800, height: 600 });
  });

  it("parses WebP VP8X dimensions", () => {
    const dims = getImageDimensions(makeWebpVP8XBuffer(2048, 1536));
    expect(dims).toEqual({ width: 2048, height: 1536 });
  });

  it("returns null for too-small buffer", () => {
    expect(getImageDimensions(Buffer.alloc(10))).toBeNull();
  });

  it("returns null for unrecognized format", () => {
    const buf = Buffer.alloc(30);
    buf.fill(0x42);
    expect(getImageDimensions(buf)).toBeNull();
  });

  it("returns null for JPEG without SOF marker", () => {
    // JPEG SOI + some non-SOF markers that terminate
    const buf = Buffer.alloc(30);
    buf[0] = 0xff; buf[1] = 0xd8;
    // Fill with 0x00 — the parser should fail to find 0xff prefix
    expect(getImageDimensions(buf)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// dimensionsToSizeKey
// ---------------------------------------------------------------------------

describe("dimensionsToSizeKey", () => {
  it("returns 1K for small images (max dim <= 1024)", () => {
    expect(dimensionsToSizeKey({ width: 800, height: 600 })).toBe("1K");
    expect(dimensionsToSizeKey({ width: 1024, height: 1024 })).toBe("1K");
  });

  it("returns 2K for medium images (max dim <= 2048)", () => {
    expect(dimensionsToSizeKey({ width: 1920, height: 1080 })).toBe("2K");
    expect(dimensionsToSizeKey({ width: 2048, height: 2048 })).toBe("2K");
  });

  it("returns 4K for large images (max dim > 2048)", () => {
    expect(dimensionsToSizeKey({ width: 3840, height: 2160 })).toBe("4K");
    expect(dimensionsToSizeKey({ width: 4096, height: 4096 })).toBe("4K");
  });
});

// ---------------------------------------------------------------------------
// isAllowedMimeType
// ---------------------------------------------------------------------------

describe("isAllowedMimeType", () => {
  it("accepts JPEG, PNG, WebP", () => {
    expect(isAllowedMimeType("image/jpeg")).toBe(true);
    expect(isAllowedMimeType("image/png")).toBe(true);
    expect(isAllowedMimeType("image/webp")).toBe(true);
  });

  it("rejects other types", () => {
    expect(isAllowedMimeType("image/tiff")).toBe(false);
    expect(isAllowedMimeType("image/x-nikon-nef")).toBe(false);
    expect(isAllowedMimeType("application/octet-stream")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// detectMimeType
// ---------------------------------------------------------------------------

describe("detectMimeType", () => {
  it("detects PNG from magic bytes", () => {
    expect(detectMimeType(makePngBuffer(1, 1))).toBe("image/png");
  });

  it("detects JPEG from SOI marker", () => {
    expect(detectMimeType(makeJpegBuffer(1, 1))).toBe("image/jpeg");
  });

  it("detects WebP from RIFF+WEBP", () => {
    expect(detectMimeType(makeWebpVP8XBuffer(1, 1))).toBe("image/webp");
  });

  it("returns null for unrecognized data", () => {
    expect(detectMimeType(Buffer.from("hello world"))).toBeNull();
  });

  it("returns null for too-short buffer", () => {
    expect(detectMimeType(Buffer.alloc(2))).toBeNull();
  });
});
