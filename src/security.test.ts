import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { scanForSecrets, RateLimiter } from "./security.js";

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
  it("allows exactly 100 base64-like chars (boundary)", () => {
    // Must also avoid any other patterns — 100 "A"s don't match anything else.
    expect(scanForSecrets("A".repeat(100))).toBeNull();
  });
  it("allows short base64-like strings", () => {
    expect(scanForSecrets("The color code is AABBCCDD")).toBeNull();
  });
  it("detects credentials reference case-insensitively", () => {
    expect(scanForSecrets("Load from CREDENTIALS.json")).not.toBeNull();
    expect(scanForSecrets("Load from Credentials.json")).not.toBeNull();
  });
  it("returns a descriptive reason string", () => {
    const result = scanForSecrets("My key is sk-test1234567890");
    expect(result).toContain("API key");
  });
  it("returns null for an empty string", () => {
    expect(scanForSecrets("")).toBeNull();
  });
  it("detects AWS access key prefix AKIA", () => {
    expect(scanForSecrets("Key is AKIAIOSFODNN7EXAMPLE")).not.toBeNull();
  });
  it("detects Stripe live key prefix sk_live_", () => {
    expect(scanForSecrets("Stripe key sk_live_abcdefghij")).not.toBeNull();
  });
  it("detects Stripe test key prefix sk_test_", () => {
    expect(scanForSecrets("Test key sk_test_abcdefghij")).not.toBeNull();
  });
  it("detects GitHub fine-grained PAT prefix github_pat_", () => {
    expect(scanForSecrets("Token github_pat_ABCDEFGHIJ1234")).not.toBeNull();
  });

  // --- Patterns added by the prompt-injection hardening spec ---
  it("detects AWS session key prefix ASIA", () => {
    expect(scanForSecrets("Session ASIAIOSFODNN7EXAMPLE")).not.toBeNull();
  });
  it("detects aws_secret_access_key reference (case-insensitive)", () => {
    expect(scanForSecrets("aws_secret_access_key = wJalrXUtnFEMI")).not.toBeNull();
    expect(scanForSecrets("AWS_SECRET_ACCESS_KEY config")).not.toBeNull();
  });
  it("detects JWT-shaped tokens", () => {
    expect(scanForSecrets("Token eyJabcdefghij.eyJklmnopqrst.AbCdEfGhIjKl")).not.toBeNull();
  });
  it("detects Bearer tokens", () => {
    expect(scanForSecrets("Authorization: Bearer abcdefghij1234567890ABCD")).not.toBeNull();
  });
  it("detects PEM private key blocks", () => {
    expect(scanForSecrets("-----BEGIN RSA PRIVATE KEY-----")).not.toBeNull();
    expect(scanForSecrets("-----BEGIN OPENSSH PRIVATE KEY-----")).not.toBeNull();
    expect(scanForSecrets("-----BEGIN PRIVATE KEY-----")).not.toBeNull();
  });
  it("detects database connection strings with embedded credentials", () => {
    expect(scanForSecrets("postgres://user:pass@host:5432/db")).not.toBeNull();
    expect(scanForSecrets("mongodb+srv://u:p@cluster.mongodb.net")).not.toBeNull();
    expect(scanForSecrets("redis://u:p@host:6379")).not.toBeNull();
  });
  it("detects Google service account JSON fragments", () => {
    expect(scanForSecrets('"type": "service_account",')).not.toBeNull();
  });
  it("detects Anthropic API keys", () => {
    expect(scanForSecrets("Key sk-ant-api03-abcdef1234567890")).not.toBeNull();
  });
  it("detects Stripe restricted keys", () => {
    expect(scanForSecrets("Stripe rk_live_abcdef1234567890ABCDE")).not.toBeNull();
    expect(scanForSecrets("Stripe rk_test_abcdef1234567890ABCDE")).not.toBeNull();
  });
  it("detects GitLab personal access tokens", () => {
    expect(scanForSecrets("Token glpat-abcdef1234567890ABCDE")).not.toBeNull();
  });

  // --- False-positive guards ---
  it("does not flag long slug-like descriptive prompts", () => {
    // Slugs have hyphens, which break the base64 character class.
    expect(scanForSecrets(
      "super-long-descriptive-image-prompt-about-a-banana-in-space-with-stars-and-galaxies-rendered-in-watercolor-style",
    )).toBeNull();
  });
  it("does not flag long single words shorter than the base64 threshold", () => {
    // 100 'a's hits the boundary (101 is the lower bound).
    expect(scanForSecrets("a".repeat(100))).toBeNull();
  });
});

describe("RateLimiter", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("allows requests under the limit", () => {
    const limiter = new RateLimiter(5);
    for (let i = 0; i < 4; i++) limiter.record();
    expect(limiter.check()).toBeNull();
  });

  it("blocks requests at the limit", () => {
    const limiter = new RateLimiter(3);
    for (let i = 0; i < 3; i++) limiter.record();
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

  it("handles limit of 1 at exact boundary", () => {
    const limiter = new RateLimiter(1);
    expect(limiter.check()).toBeNull(); // 0 records → allowed
    limiter.record();
    expect(limiter.check()).not.toBeNull(); // 1 record → blocked
  });

  it("reports wait time rounded up to at least 1 minute", () => {
    const limiter = new RateLimiter(1);
    limiter.record();
    vi.advanceTimersByTime(59 * 60 * 1000 + 30_000); // 59m 30s elapsed
    const result = limiter.check();
    expect(result).toMatch(/~1 minutes/);
  });

  it("refuses a request larger than the whole limit, even when empty", () => {
    expect(new RateLimiter(5).check(6)).toMatch(/more than the 5\/hour limit/);
  });

  it("reserve takes slots at once and refuses a second that doesn't fit", () => {
    const limiter = new RateLimiter(10);
    const a = limiter.reserve(7);
    expect(typeof a).not.toBe("string");
    expect(limiter.reserve(7)).toMatch(/^Rate limit reached/);
  });

  it("settle shrinks or grows the reservation to the billed count, once", () => {
    const limiter = new RateLimiter(10);
    const r = limiter.reserve(7);
    if (typeof r === "string") throw new Error(r);
    r.settle(3);
    r.settle(9); // ignored: already settled
    expect(limiter.check(7)).toBeNull();
    expect(limiter.check(8)).not.toBeNull();
    const g = limiter.reserve(1);
    if (typeof g === "string") throw new Error(g);
    g.settle(4);
    expect(limiter.check(3)).toBeNull();
    expect(limiter.check(4)).not.toBeNull();
  });

  it("release gives every slot back", () => {
    const limiter = new RateLimiter(10);
    const r = limiter.reserve(10);
    if (typeof r === "string") throw new Error(r);
    r.release();
    expect(limiter.check(10)).toBeNull();
  });

  it("release after settle keeps the billed slots", () => {
    const limiter = new RateLimiter(10);
    const r = limiter.reserve(4);
    if (typeof r === "string") throw new Error(r);
    r.settle(4);
    r.release();
    expect(limiter.check(6)).toBeNull();
    expect(limiter.check(7)).not.toBeNull();
  });

  it("release after the slots expired leaves newer slots alone", () => {
    const limiter = new RateLimiter(10);
    const r = limiter.reserve(4);
    if (typeof r === "string") throw new Error(r);
    vi.advanceTimersByTime(61 * 60 * 1000);
    expect(limiter.check()).toBeNull(); // prunes the expired reservation
    limiter.record(3);
    r.release();
    expect(limiter.check(7)).toBeNull();
    expect(limiter.check(8)).not.toBeNull();
  });
});
