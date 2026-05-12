// gemini-nano-banana MCP server — stdio entry point (local / Claude Code).
// Spawned as a subprocess by Claude Code; communicates via JSON-RPC over
// stdin/stdout. Use http.ts instead for cloud / shared deployments.

import * as path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, log } from "./server.js";

async function main(): Promise<void> {
  // Fail fast at startup rather than at the first tool call. The Gemini SDK
  // would also throw later, but a clear stderr message is much easier for
  // users to find when debugging an MCP registration.
  if (!process.env.GEMINI_API_KEY) {
    process.stderr.write("ERROR: GEMINI_API_KEY environment variable is required.\n");
    process.exit(1);
  }

  const server = createMcpServer();
  log("info", "Connecting via stdio transport");
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Only auto-run when invoked as a script — not when imported by tests.
// Compares the current module URL against argv[1] (the script Node was told
// to run); when they match, this file is the entry point.
const isMain = process.argv[1] && new URL(import.meta.url).pathname === path.resolve(process.argv[1]);
if (isMain) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Fatal: ${msg}\n`);
    process.exit(1);
  });
}
