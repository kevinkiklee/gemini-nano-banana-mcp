import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Never let the suite find the real Antigravity CLI and spend quota;
    // agy tests inject fakes through ServerDeps / AgyDeps instead.
    env: { IMAGE_BACKEND: "api" },
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary", "html"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        // Pure type definitions — no executable code to cover.
        "src/gemini-types.ts",
        // Entry-point shims that only run when `import.meta.url === argv[1]`;
        // covered by integration tests via the factories they call.
        "src/server/index.ts",
        "src/server/http.ts",
        "dist/**",
        "scripts/**",
      ],
      thresholds: {
        // Global floor for every file not listed below.
        lines: 95,
        branches: 90,
        functions: 95,
        statements: 95,
        // Strict floor for core logic modules.
        "src/security.ts": { lines: 100, branches: 95, functions: 100, statements: 100 },
        "src/gemini.ts": { lines: 100, branches: 95, functions: 100, statements: 100 },
        "src/utils.ts": { lines: 100, branches: 95, functions: 100, statements: 100 },
        "src/sanitize.ts": { lines: 100, branches: 90, functions: 100, statements: 100 },
      },
    },
  },
});
