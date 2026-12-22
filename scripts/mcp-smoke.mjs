// MCP smoke test: starts the pinned local `sic-escrow-mcp` over stdio and
// asserts that tools/list exposes exactly the 15 SIC tools (5 read + 10 write).
// Read-only: lists tools, never calls one, needs no RPC and no private key.
// The raw output of every run is written to mcp-smoke.log next to this package.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** Splits a command line on spaces, honouring single and double quotes. */
export function splitArgs(input) {
  const out = [];
  let current = "";
  let quote = null;
  let started = false;
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === " ") {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) out.push(current);
  return out;
}

const logPath = fileURLToPath(new URL("../logs/mcp-smoke.log", import.meta.url));
const lines = [];
const log = (line) => {
  lines.push(line);
  console.log(line);
};
const flush = () => writeFileSync(logPath, `${lines.join("\n")}\n`);

// The exact tool surface of sic-escrow-mcp@0.1.0 (5 read + 10 write); a missing
// OR extra tool fails the smoke, so the plugin map and the server can't drift.
const expected = [
  "sic_config",
  "sic_quote",
  "sic_read_task",
  "sic_preview_resolve",
  "sic_list_tasks",
  "sic_post_task",
  "sic_assign_worker",
  "sic_resolve",
  "sic_claim",
  "sic_submit",
  "sic_accept",
  "sic_dispute",
  "sic_refund",
  "sic_cancel",
  "sic_finalize",
];

// The pinned server from node_modules (no npx, no floating latest version).
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const manifestPath = path.join(packageRoot, "node_modules", "sic-escrow-mcp", "package.json");
if (!existsSync(manifestPath)) {
  console.error(`sic-escrow-mcp is not installed (${manifestPath}); run npm ci.`);
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.["sic-escrow-mcp"];
const entry = path.resolve(path.dirname(manifestPath), bin);
// The built plugin owns the child-env policy (src/mcp.ts): the smoke must see
// exactly what a real MCP child would, not the whole agent environment.
let mcpChildEnv;
try {
  ({ mcpChildEnv } = await import("../dist/mcp.js"));
} catch {
  console.error("dist/mcp.js is missing: run `npm run build` before `npm run smoke:mcp`.");
  process.exit(1);
}
const env = mcpChildEnv(process.env);
const transport = new StdioClientTransport({
  command: process.env.SIC_MCP_COMMAND ?? process.execPath,
  args: splitArgs(process.env.SIC_MCP_ARGS ?? entry),
  env,
  stderr: "inherit",
});

const client = new Client({ name: "sic-mcp-smoke", version: "0.0.0" });
let ok = false;
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  log(`tools/list -> ${tools.length} tools`);
  for (const name of names) log(`- ${name}`);

  const missing = expected.filter((name) => !names.includes(name));
  const extra = names.filter((name) => !expected.includes(name));
  log(`coverage ${expected.length - missing.length}/${expected.length}: ${expected.filter((name) => names.includes(name)).join(", ")}`);
  if (missing.length) log(`missing: ${missing.join(", ")}`);
  if (extra.length) log(`unexpected: ${extra.join(", ")}`);

  ok = missing.length === 0 && extra.length === 0 && names.length === expected.length;
  log(ok ? "SMOKE OK" : "SMOKE FAILED");
} catch (error) {
  log(`SMOKE ERROR: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await client.close().catch(() => {});
  flush();
}
process.exit(ok ? 0 : 1);
