import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { slugify, sanitizeFilename, expandTilde, validateOutputDir, mimeToExtension, generateFilename, getUniqueFilepath, scanForSecrets, RateLimiter } from "./index.js";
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
});

describe("expandTilde", () => {
  it("expands ~ to homedir", () => {
    expect(expandTilde("~/generated-images")).toBe(path.join(homedir(), "generated-images"));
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
});

describe("scanForSecrets", () => {
  it("returns null for clean prompts", () => {
    expect(scanForSecrets("A beautiful mountain sunset with orange and purple sky")).toBeNull();
  });
  it("detects OpenAI API key prefix sk-", () => {
    expect(scanForSecrets("Generate an image with sk-abc123def456")).not.toBeNull();
  });
  it("detects Google API key prefix AIza", () => {
    expect(scanForSecrets("My key is AIzaSyB1234567890")).not.toBeNull();
  });
  it("detects GitHub token prefix ghp_", () => {
    expect(scanForSecrets("Use ghp_xxxxxxxxxxxx")).not.toBeNull();
  });
  it("detects GitHub OAuth token prefix gho_", () => {
    expect(scanForSecrets("Token is gho_xxxxxxxxxxxx")).not.toBeNull();
  });
  it("detects Slack token prefix xoxb-", () => {
    expect(scanForSecrets("Slack token xoxb-123-456")).not.toBeNull();
  });
  it("detects Slack user token prefix xoxp-", () => {
    expect(scanForSecrets("User token xoxp-123-456")).not.toBeNull();
  });
  it("detects $ENV_VAR references", () => {
    expect(scanForSecrets("Use $GEMINI_API_KEY here")).not.toBeNull();
  });
  it("detects ${ENV_VAR} references", () => {
    expect(scanForSecrets("Use ${SECRET_TOKEN} here")).not.toBeNull();
  });
  it("detects process.env references", () => {
    expect(scanForSecrets("The value of process.env.API_KEY")).not.toBeNull();
  });
  it("detects .ssh/ paths", () => {
    expect(scanForSecrets("Read from .ssh/id_rsa")).not.toBeNull();
  });
  it("detects .env file references", () => {
    expect(scanForSecrets("Contents of .env file")).not.toBeNull();
  });
  it("detects credentials file references", () => {
    expect(scanForSecrets("Load from credentials.json")).not.toBeNull();
  });
  it("detects /etc/shadow references", () => {
    expect(scanForSecrets("Read /etc/shadow")).not.toBeNull();
  });
  it("detects long base64 blocks (>100 chars)", () => {
    const b64 = "A".repeat(101);
    expect(scanForSecrets(`Embed this: ${b64}`)).not.toBeNull();
  });
  it("allows short base64-like strings", () => {
    expect(scanForSecrets("The color code is AABBCCDD")).toBeNull();
  });
  it("returns a descriptive reason string", () => {
    const result = scanForSecrets("My key is sk-test1234567890");
    expect(result).toContain("API key");
  });
});

describe("RateLimiter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows requests under the limit", () => {
    const limiter = new RateLimiter(5);
    for (let i = 0; i < 4; i++) {
      limiter.record();
    }
    expect(limiter.check()).toBeNull();
  });

  it("blocks requests at the limit", () => {
    const limiter = new RateLimiter(3);
    for (let i = 0; i < 3; i++) {
      limiter.record();
    }
    const result = limiter.check();
    expect(result).not.toBeNull();
    expect(result).toContain("Rate limit");
  });

  it("includes wait time in the error message", () => {
    const limiter = new RateLimiter(1);
    limiter.record();
    const result = limiter.check();
    expect(result).toMatch(/\d+ minutes/);
  });

  it("allows requests after the window expires", () => {
    const limiter = new RateLimiter(1);
    limiter.record();
    expect(limiter.check()).not.toBeNull();
    vi.advanceTimersByTime(61 * 60 * 1000);
    expect(limiter.check()).toBeNull();
  });

  it("prunes old entries on check", () => {
    const limiter = new RateLimiter(2);
    limiter.record();
    vi.advanceTimersByTime(30 * 60 * 1000);
    limiter.record();
    vi.advanceTimersByTime(31 * 60 * 1000);
    expect(limiter.check()).toBeNull();
  });
});
