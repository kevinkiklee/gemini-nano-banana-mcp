// Retry/backoff primitives for the Gemini SDK wrapper. Extracted from
// gemini.ts so that module stays under the 150-line convention.

export function isTransientError(err: unknown): boolean {
  if (err instanceof Error && "status" in err) {
    const status = (err as { status: unknown }).status;
    return status === 429 || status === 503;
  }
  if (err instanceof TypeError) return true;
  // SDK sometimes wraps the upstream JSON in a plain Error.message.
  if (err instanceof Error && /\b503\b|UNAVAILABLE|"code":\s*503/i.test(err.message)) return true;
  return false;
}

export function isOverloaded(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ("status" in err && (err as { status: unknown }).status === 503) return true;
  return /\b503\b|UNAVAILABLE|overloaded|high demand/i.test(err.message);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Full-jitter exponential backoff caps (ms). Worst-case wait ≈ 62s.
// https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
const BACKOFF_CAPS_MS = [2_000, 4_000, 8_000, 16_000, 32_000] as const;
export const MAX_ATTEMPTS = BACKOFF_CAPS_MS.length + 1;

export function backoffDelayMs(attempt: number, rand: () => number = Math.random): number {
  if (attempt < 1 || attempt > BACKOFF_CAPS_MS.length) return 0;
  return Math.floor(rand() * BACKOFF_CAPS_MS[attempt - 1]);
}
