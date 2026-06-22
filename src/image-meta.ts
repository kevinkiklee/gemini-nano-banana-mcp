// Lightweight image dimension reader. Parses JPEG SOF, PNG IHDR, and WebP
// VP8/VP8L/VP8X headers to extract width/height without loading the full image
// into memory or pulling in an external dependency.

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Extract dimensions from a JPEG/PNG/WebP buffer by reading the header bytes.
 * Returns null if the format is unrecognized or the header is malformed.
 */
export function getImageDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 12) return null;

  // PNG: 8-byte magic + IHDR chunk at offset 16 (width) and 20 (height)
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    if (buf.length < 24) return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return { width, height };
  }

  // JPEG: scan for SOF0/SOF2 markers (0xFF 0xC0 or 0xFF 0xC2)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return parseJpegDimensions(buf);
  }

  // WebP: RIFF header + "WEBP" at offset 8
  if (buf.slice(0, 4).toString("ascii") === "RIFF" &&
      buf.slice(8, 12).toString("ascii") === "WEBP") {
    return parseWebpDimensions(buf);
  }

  return null;
}

function parseJpegDimensions(buf: Buffer): ImageDimensions | null {
  let offset = 2; // skip SOI marker
  while (offset < buf.length - 1) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1];
    // SOF markers: C0-C3, C5-C7, C9-CB, CD-CF
    if (isSOFMarker(marker)) {
      if (offset + 9 > buf.length) return null;
      const height = buf.readUInt16BE(offset + 5);
      const width = buf.readUInt16BE(offset + 7);
      return { width, height };
    }
    // Skip non-SOF markers
    if (offset + 3 >= buf.length) return null;
    const segmentLength = buf.readUInt16BE(offset + 2);
    offset += 2 + segmentLength;
  }
  return null;
}

function isSOFMarker(marker: number): boolean {
  return (marker >= 0xc0 && marker <= 0xc3) ||
         (marker >= 0xc5 && marker <= 0xc7) ||
         (marker >= 0xc9 && marker <= 0xcb) ||
         (marker >= 0xcd && marker <= 0xcf);
}

function parseWebpDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 30) return null;
  const chunk = buf.slice(12, 16).toString("ascii");

  if (chunk === "VP8 " && buf.length >= 30) {
    // Lossy VP8: width at byte 26-27, height at 28-29 (little-endian, 14 bits)
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }

  if (chunk === "VP8L" && buf.length >= 25) {
    // Lossless VP8L: dimensions packed in 4 bytes starting at offset 21
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }

  if (chunk === "VP8X" && buf.length >= 30) {
    // Extended VP8X: canvas size at offset 24 (3 bytes width) and 27 (3 bytes height)
    const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
    const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
    return { width, height };
  }

  return null;
}

export type SizeKey = "1K" | "2K" | "4K";

/** Map image dimensions to the nearest Gemini-supported size key. */
export function dimensionsToSizeKey(dims: ImageDimensions): SizeKey {
  const maxDim = Math.max(dims.width, dims.height);
  if (maxDim <= 1024) return "1K";
  if (maxDim <= 2048) return "2K";
  return "4K";
}

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** Validate that a MIME type is one we accept for editing. */
export function isAllowedMimeType(mime: string): boolean {
  return ALLOWED_MIME_TYPES.has(mime);
}

/**
 * Infer MIME type from the first bytes of a file buffer.
 * Returns null if unrecognized.
 */
export function detectMimeType(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf.slice(0, 4).toString("ascii") === "RIFF" &&
      buf.length >= 12 && buf.slice(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}
