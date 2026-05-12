import { describe, it, expect } from "vitest";
import { slugify, sanitizeFilename, expandTilde, validateOutputDir, mimeToExtension, generateFilename, getUniqueFilepath, MAX_COLLISION_ATTEMPTS } from "./utils.js";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";

describe("slugify", () => {
  it("lowercases and replaces non-alphanumeric with dashes", () => {
    expect(slugify("A Futuristic City at Sunset")).toBe("a-futuristic-city-at-sunset");
  });
  it("collapses consecutive dashes", () => {
    expect(slugify("hello   world!!!")).toBe("hello-world");
  });
  it("trims to maxLen characters", () => {
    const result = slugify("a".repeat(100), 50);
    expect(result.length).toBeLessThanOrEqual(50);
  });
  it("strips leading and trailing dashes", () => {
    expect(slugify("---hello---")).toBe("hello");
  });
  it("handles empty string", () => {
    expect(slugify("")).toBe("");
  });
  it("does not cut in the middle of a word when trimming", () => {
    const result = slugify("the quick brown fox jumps over the lazy dog", 20);
    expect(result.endsWith("-")).toBe(false);
  });
});

describe("sanitizeFilename", () => {
  it("strips path separators", () => {
    expect(sanitizeFilename("my/file\\name")).toBe("myfilename");
  });
  it("strips dot-dot sequences", () => {
    expect(sanitizeFilename("../etc/passwd")).toBe("etcpasswd");
  });
  it("strips null bytes", () => {
    expect(sanitizeFilename("file\0name")).toBe("filename");
  });
  it("strips non-printable characters", () => {
    expect(sanitizeFilename("file\x01\x02name")).toBe("filename");
  });
  it("strips leading/trailing dots and spaces", () => {
    expect(sanitizeFilename("..hidden..")).toBe("hidden");
  });
  it("rejects result with no alphanumeric characters", () => {
    expect(() => sanitizeFilename("---")).toThrow("Filename must contain at least one alphanumeric character");
  });
  it("rejects result longer than 200 characters", () => {
    expect(() => sanitizeFilename("a".repeat(201))).toThrow("Filename must be 1-200 characters");
  });
  it("passes through clean filenames unchanged", () => {
    expect(sanitizeFilename("my-image-2026")).toBe("my-image-2026");
  });
  it("accepts exactly 200 characters (boundary)", () => {
    const exactly200 = "a".repeat(200);
    expect(sanitizeFilename(exactly200)).toBe(exactly200);
  });
  it("accepts a single alphanumeric character", () => {
    expect(sanitizeFilename("a")).toBe("a");
  });
  it("rejects empty string after sanitization", () => {
    expect(() => sanitizeFilename("")).toThrow("Filename must be 1-200 characters");
  });
  it("rejects a string that becomes empty after stripping", () => {
    expect(() => sanitizeFilename("/\\")).toThrow("Filename must be 1-200 characters");
  });
});

describe("expandTilde", () => {
  it("expands ~ to homedir", () => {
    expect(expandTilde("~/generated-images")).toBe(path.join(homedir(), "generated-images"));
  });
  it("expands bare ~ to homedir", () => {
    expect(expandTilde("~")).toBe(homedir());
  });
  it("returns absolute paths unchanged", () => {
    expect(expandTilde("/tmp/images")).toBe("/tmp/images");
  });
  it("returns relative paths resolved from cwd", () => {
    expect(path.isAbsolute(expandTilde("./images"))).toBe(true);
  });
});

describe("validateOutputDir", () => {
  it("accepts paths within $HOME", () => {
    expect(() => validateOutputDir(path.join(homedir(), "generated-images"))).not.toThrow();
  });
  it("rejects paths outside $HOME", () => {
    expect(() => validateOutputDir("/etc/images")).toThrow("must be within");
  });
  it("accepts $HOME itself", () => {
    expect(() => validateOutputDir(homedir())).not.toThrow();
  });
  it("rejects paths that share a prefix with $HOME but are not within it", () => {
    expect(() => validateOutputDir(homedir() + "malicious/evil")).toThrow("must be within");
  });
});

describe("mimeToExtension", () => {
  it("maps image/png to .png", () => { expect(mimeToExtension("image/png")).toBe(".png"); });
  it("maps image/jpeg to .jpeg", () => { expect(mimeToExtension("image/jpeg")).toBe(".jpeg"); });
  it("maps image/webp to .webp", () => { expect(mimeToExtension("image/webp")).toBe(".webp"); });
  it("falls back to .png for unknown types", () => { expect(mimeToExtension("image/bmp")).toBe(".png"); });
});

describe("generateFilename", () => {
  it("creates a slug from the prompt with a timestamp", () => {
    const name = generateFilename("A futuristic city at sunset");
    expect(name).toMatch(/^a-futuristic-city-at-sunset-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/);
  });
  it("truncates long prompts to 50 chars in the slug portion", () => {
    const name = generateFilename("a".repeat(200));
    const parts = name.split(/(-\d{4}-\d{2}-\d{2}T)/);
    expect(parts[0].length).toBeLessThanOrEqual(50);
  });
});

describe("getUniqueFilepath", () => {
  it("returns the original path if no collision", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "nano-test-"));
    const result = await getUniqueFilepath(dir, "test-image", ".png");
    expect(result).toBe(path.join(dir, "test-image.png"));
    fs.rmSync(dir, { recursive: true });
  });
  it("appends -1 if file exists", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "nano-test-"));
    fs.writeFileSync(path.join(dir, "test-image.png"), "");
    const result = await getUniqueFilepath(dir, "test-image", ".png");
    expect(result).toBe(path.join(dir, "test-image-1.png"));
    fs.rmSync(dir, { recursive: true });
  });
  it("increments counter until unique", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "nano-test-"));
    fs.writeFileSync(path.join(dir, "test-image.png"), "");
    fs.writeFileSync(path.join(dir, "test-image-1.png"), "");
    fs.writeFileSync(path.join(dir, "test-image-2.png"), "");
    const result = await getUniqueFilepath(dir, "test-image", ".png");
    expect(result).toBe(path.join(dir, "test-image-3.png"));
    fs.rmSync(dir, { recursive: true });
  });
  it("throws after MAX_COLLISION_ATTEMPTS exhausted", async () => {
    // Inject an `exists` predicate that always returns true to simulate a
    // directory where every candidate filename is taken.
    const alwaysExists = async () => true;
    await expect(getUniqueFilepath("/tmp/nonexistent-for-test", "busy", ".png", alwaysExists))
      .rejects.toThrow(/Too many filename collisions/);
  });
});

describe("MAX_COLLISION_ATTEMPTS", () => {
  it("exports a reasonable limit constant", () => {
    expect(MAX_COLLISION_ATTEMPTS).toBe(1000);
    expect(MAX_COLLISION_ATTEMPTS).toBeGreaterThan(0);
  });
});
