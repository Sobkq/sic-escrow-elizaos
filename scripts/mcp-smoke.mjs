// MCP smoke test: starts the pinned local `sic-escrow-mcp` over stdio and
// asserts that tools/list exposes exactly the 15 SIC tools (5 read + 10 write).
// Read-only: lists tools, never calls one, needs no RPC and no private key.
// The raw output of every run is written to mcp-smoke.log next to this package.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * Arguments for the smoke's MCP child, always as an array: a path with a space
 * (a Windows user profile, a checkout under "My Project") is one argument and
 * must never be split on whitespace. `SIC_MCP_ARGS` is a JSON array of strings,
 * or a single argument taken verbatim; unset keeps the default.
 */
export function parseArgs(input, fallback) {
  const raw = input?.trim();
  if (!raw) return fallback;
  if (!raw.startsWith("[")) return [raw];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`SIC_MCP_ARGS is not valid JSON (${raw}): ${detail}`);
  }
  if (!Array.isArray(parsed) || parsed.some((arg) => typeof arg !== "string")) {
    throw new Error("SIC_MCP_ARGS must be a JSON array of strings.");
  }
  const args = parsed.map((arg) => arg.trim()).filter((arg) => arg.length > 0);
  if (args.length === 0) return fallback;
  return args;
}

const MCP_SMOKE_TIMEOUT_MS = 60_000;

function envValue(key) {
  const direct = process.env[key]?.trim();
  if (direct) return direct;
  if (process.platform !== "win32") return undefined;
  const upper = key.toUpperCase();
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase() === upper) {
      const trimmed = process.env[name]?.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function withTimeout(promise, ms, label, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${label} timed out after ${ms} ms`));
    }, ms);
    timer.unref?.();
  });
  // Prevent unhandled rejection if the original loses the race.
  void Promise.resolve(promise).catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function main() {
  const logPath = fileURLToPath(new URL("../logs/mcp-smoke.log", import.meta.url));
  mkdirSync(path.dirname(logPath), { recursive: true });
  const lines = [];
  const log = (line) => {
    lines.push(line);
    console.log(line);
  };
  const flush = () => writeFileSync(logPath, `${lines.join("\n")}\n`);

  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < 24) {
    log(`Node.js >= 24 is required (running ${process.version}).`);
    flush();
    process.exitCode = 1;
    return;
  }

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

  // The built plugin owns the child-env policy and MCP entry resolution
  // (src/mcp.ts): the smoke must see exactly what a real MCP child would.
  let mcpChildEnv;
  let sicMcpEntry;
  try {
    ({ mcpChildEnv, sicMcpEntry } = await import("../dist/mcp.js"));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    const missingDist = code === "ERR_MODULE_NOT_FOUND" && /dist[\\/]+mcp\.js/.test(msg);
    log(missingDist ? "dist/mcp.js is missing: run `npm run build` before `npm run smoke:mcp`." : msg);
    flush();
    process.exitCode = 1;
    return;
  }

  // The pinned server entry (no npx, no floating latest version), resolved the
  // same way as the plugin (including hoisted installs).
  let entry;
  try {
    entry = sicMcpEntry();
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    flush();
    process.exitCode = 1;
    return;
  }

  let ok = false;
  let client;
  let transport;
  try {
    const env = mcpChildEnv(process.env);
    transport = new StdioClientTransport({
      command: envValue("SIC_MCP_COMMAND") || process.execPath,
      args: parseArgs(envValue("SIC_MCP_ARGS"), [entry]),
      env,
      // Keep child stderr out of the terminal/log: it may include sensitive env values.
      stderr: "pipe",
    });
    // Drain stderr to avoid backpressure deadlock; do not print (may contain secrets).
    // Resume after start(): the stdio streams do not exist before connect() starts transport.
    const origStart = transport.start.bind(transport);
    transport.start = async (...startArgs) => {
      const result = await origStart(...startArgs);
      transport.stderr?.resume();
      return result;
    };
    transport.stderr?.resume();
    client = new Client({ name: "sic-mcp-smoke", version: "0.0.0" });

    const connectPromise = client.connect(transport);
    transport.stderr?.resume();
    await withTimeout(connectPromise, MCP_SMOKE_TIMEOUT_MS, "MCP connect", () => {
      void transport?.close().catch(() => {});
    });
    transport.stderr?.resume();
    const { tools } = await withTimeout(client.listTools(), MCP_SMOKE_TIMEOUT_MS, "MCP listTools", () => { void transport?.close().catch(() => {}); });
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
    await withTimeout(Promise.resolve(client?.close()).catch(() => {}), 5_000, "MCP client close", () => { void transport?.close().catch(() => {}); }).catch(() => {});
    await withTimeout(Promise.resolve(transport?.close()).catch(() => {}), 5_000, "MCP transport close").catch(() => {});
    flush();
  }
  process.exitCode = ok ? 0 : 1;
}

// Importable from tests: only a direct `node scripts/mcp-smoke.mjs` starts a server.
const invokedAsScript = () => {
  if (!process.argv[1]) return false;
  const argvPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32"
    ? argvPath.toLowerCase() === selfPath.toLowerCase()
    : argvPath === selfPath;
};
if (invokedAsScript()) {
  try {
    await main();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`SMOKE ERROR: ${msg}`);
    process.exitCode = 1;
  }
}
