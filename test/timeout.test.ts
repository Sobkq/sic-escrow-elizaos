// Call timeout: SIC_MCP_TIMEOUT_MS (default 60 s) must reach client.callTool,
// connect and listTools. The client is a fake, so no server or slow stdio round
// trip is involved.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import {
  createStdioMcpCaller,
  DEFAULT_MCP_TIMEOUT_MS,
  labeledStderr,
  MAX_TIMER_MS,
  mcpChildEnv,
  mcpTimeoutMs,
  redactedStderr,
  SIC_CHILD_ENV,
  sicMcpEntry,
  sicMcpServerParams,
  type McpClientLike,
} from "../src/mcp.js";
import { redactEnvValues } from "../src/guards/redact.js";
// @ts-expect-error - plain .mjs script without declarations; its main() is guarded, so importing starts no server.
import { parseArgs } from "../scripts/mcp-smoke.mjs";

/** Every SIC_* name the installed (pinned) MCP server mentions, read from its dist. */
function installedSicMcpEnvNames(): string[] {
  const require = createRequire(import.meta.url);
  let dir: string;
  try {
    dir = path.dirname(require.resolve("sic-escrow-mcp/package.json"));
  } catch {
    // Older package exports: walk up from the main entry to its package root.
    dir = path.dirname(require.resolve("sic-escrow-mcp"));
    while (!existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  }
  const names = new Set<string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) for (const match of readFileSync(full, "utf8").matchAll(/SIC_[A-Z0-9_]+/g)) names.add(match[0]);
    }
  };
  walk(dir);
  return [...names].sort();
}

describe("MCP call timeout", { concurrency: false }, () => {
  test("defaults to 60000 ms", () => {
    assert.equal(DEFAULT_MCP_TIMEOUT_MS, 60_000);
    assert.equal(mcpTimeoutMs({}), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "" }), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "  " }), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "abc" }), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "0" }), 60_000);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "-5" }), 60_000);
  });

  test("SIC_MCP_TIMEOUT_MS overrides the default", () => {
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "1500" }), 1500);
  });

  test("a timeout above 2^31-1 falls back to the default like the RPC timeout, never disables the timer", () => {
    assert.equal(MAX_TIMER_MS, 2 ** 31 - 1);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: String(MAX_TIMER_MS) }), MAX_TIMER_MS);
    // setTimeout would fire after 1 ms for a larger delay: keep the safe default.
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: String(MAX_TIMER_MS + 1) }), DEFAULT_MCP_TIMEOUT_MS);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "1e10" }), DEFAULT_MCP_TIMEOUT_MS);
    assert.equal(mcpTimeoutMs({ SIC_MCP_TIMEOUT_MS: "Infinity" }), DEFAULT_MCP_TIMEOUT_MS);
  });

  test("createStdioMcpCaller passes the timeout to client.callTool", async () => {
    const seen: Array<number | undefined> = [];
    const client: McpClientLike = {
      async listTools() {
        return { tools: [{ name: "sic_config" }] };
      },
      async callTool(_params, _schema, options) {
        seen.push(options?.timeout);
        return { content: [{ type: "text", text: "ok" }], isError: false };
      },
      async close() {},
    };
    const caller = await createStdioMcpCaller({ env: { SIC_MCP_TIMEOUT_MS: "1234" } }, { connect: async () => client });
    assert.deepEqual(await caller.listTools(), ["sic_config"]);
    assert.deepEqual(await caller.callTool("sic_config"), { text: "ok", isError: false });
    await caller.callTool("sic_list_tasks", { page: "2" });
    assert.deepEqual(seen, [1234, 1234]);
    await caller.close();
  });

  test("the child MCP process gets only allowed env: explicit SIC_*, PATH, proxy and TLS", () => {
    const env = mcpChildEnv({
      SIC_RPC_URL: "http://127.0.0.1:8545",
      SIC_PRIVATE_KEY: "0xkey",
      SIC_MCP_ALLOW_WRITES: "true",
      SIC_GITHUB_TOKEN: "ghp_secret",
      SIC_RANDOM_SETTING: "nope",
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      HOME: "/home/agent",
      HTTPS_PROXY: "http://proxy:8080",
      NO_PROXY: "127.0.0.1",
      NODE_EXTRA_CA_CERTS: "C:\\certs\\ca.pem",
      SSL_CERT_FILE: "C:\\certs\\ca.pem",
      GITHUB_TOKEN: "ghp_secret",
      AWS_SECRET_ACCESS_KEY: "aws_secret",
      RANDOM_VAR: "nope",
    });
    assert.equal(env.SIC_RPC_URL, "http://127.0.0.1:8545");
    assert.equal(env.SIC_PRIVATE_KEY, "0xkey");
    assert.equal(env.SIC_MCP_ALLOW_WRITES, "true");
    assert.equal(env.SIC_GITHUB_TOKEN, undefined);
    assert.equal(env.SIC_RANDOM_SETTING, undefined);
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.SystemRoot, "C:\\Windows");
    assert.equal(env.HOME, "/home/agent");
    assert.equal(env.HTTPS_PROXY, "http://proxy:8080");
    assert.equal(env.NO_PROXY, "127.0.0.1");
    assert.equal(env.NODE_EXTRA_CA_CERTS, "C:\\certs\\ca.pem");
    assert.equal(env.SSL_CERT_FILE, "C:\\certs\\ca.pem");
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(env.RANDOM_VAR, undefined);
  });

  test("on Windows a lowercase SIC_* name is forwarded under its canonical spelling", () => {
    // Windows env names are case-insensitive: the guards read env.SIC_RPC_URL
    // and find `sic_rpc_url`, so the child must get it too (as the canonical name).
    const windows = mcpChildEnv({ sic_rpc_url: "http://127.0.0.1:8545", Sic_Mcp_Allow_Writes: "true", path: "C:\\bin" }, "win32");
    assert.equal(windows.SIC_RPC_URL, "http://127.0.0.1:8545");
    assert.equal(windows.SIC_MCP_ALLOW_WRITES, "true");
    assert.equal(windows.sic_rpc_url, undefined, "forwarded once, under the canonical name");
    assert.equal(windows.path, "C:\\bin", "system names keep their spelling (Windows matches them case-insensitively)");
    // POSIX names are case-sensitive: `sic_rpc_url` is not SIC_RPC_URL there,
    // neither for the guards nor for the child, so it stays dropped.
    const posix = mcpChildEnv({ sic_rpc_url: "http://127.0.0.1:8545", SIC_RPC_URL: "http://other:8545" }, "linux");
    assert.deepEqual(posix, { SIC_RPC_URL: "http://other:8545" });
  });

  test("SIC_CHILD_ENV is pinned exactly: a new SIC_* name must be a deliberate decision", () => {
    assert.deepEqual([...SIC_CHILD_ENV].sort(), [
      "SIC_ESCROW_ADDRESS",
      "SIC_MAINNET",
      "SIC_MCP_ALLOW_WRITES",
      "SIC_MCP_MAX_TASK_USDC",
      "SIC_MCP_MAX_TOTAL_USDC",
      "SIC_MCP_TIMEOUT_MS",
      "SIC_PRIVATE_KEY",
      "SIC_RPC_TIMEOUT_MS",
      "SIC_RPC_URL",
      "SIC_SPEND_LEDGER",
      "SIC_USDC_ADDRESS",
    ]);
  });

  test("every SIC_* name the installed MCP server reads is forwarded", () => {
    const read = installedSicMcpEnvNames();
    assert.ok(read.length > 0, "the server dist was found and mentions SIC_* names");
    for (const name of read) assert.ok(SIC_CHILD_ENV.has(name), `${name} is read by sic-escrow-mcp but not forwarded`);
    const env = Object.fromEntries([...SIC_CHILD_ENV].map((name) => [name, `value of ${name}`]));
    for (const [name, value] of Object.entries(mcpChildEnv(env))) assert.equal(value, `value of ${name}`, `${name} is forwarded`);
  });

  test("mcp-smoke forwards the plugin's child env, never process.env", () => {
    const smoke = readFileSync(new URL("../scripts/mcp-smoke.mjs", import.meta.url), "utf8");
    assert.match(smoke, /mcpChildEnv/);
    assert.doesNotMatch(smoke, /Object\.entries\(process\.env\)/);
    assert.ok(SIC_CHILD_ENV.has("SIC_RPC_URL"));
  });

  test("mcp-smoke passes args as an array: a path with a space stays one argument", () => {
    const entry = "C:\\Users\\Pepe\\My Project\\node_modules\\sic-escrow-mcp\\dist\\mcp.js";
    assert.deepEqual(parseArgs(undefined, [entry]), [entry]);
    assert.deepEqual(parseArgs("  ", [entry]), [entry]);
    // A single non-JSON argument is taken verbatim: no split on whitespace.
    assert.deepEqual(parseArgs(entry, [entry]), [entry]);
    assert.deepEqual(parseArgs('["--flag", "C:\\\\a b"]', [entry]), ["--flag", "C:\\a b"]);
    assert.throws(() => parseArgs('["unterminated"', [entry]), /SIC_MCP_ARGS is not valid JSON/);
    assert.throws(() => parseArgs('["a", 1]', [entry]), /JSON array of strings/);
    assert.throws(() => parseArgs("[1]", [entry]), /JSON array of strings/);
    const smoke = readFileSync(new URL("../scripts/mcp-smoke.mjs", import.meta.url), "utf8");
    assert.match(smoke, /parseArgs\((process\.env\.SIC_MCP_ARGS|envValue\("SIC_MCP_ARGS"\))/);
    assert.doesNotMatch(smoke, /splitArgs|split\(" "\)/);
  });

  test("connect timed out: a hanging connect fails after SIC_MCP_TIMEOUT_MS", async () => {
    await assert.rejects(
      () => createStdioMcpCaller({ env: { SIC_MCP_TIMEOUT_MS: "20" } }, { connect: () => new Promise<McpClientLike>(() => {}) }),
      /connect timed out after 20 ms/,
    );
  });

  test("listTools timed out: a hanging listTools fails after SIC_MCP_TIMEOUT_MS", async () => {
    const client: McpClientLike = {
      listTools: () => new Promise(() => {}),
      async callTool() {
        return { content: [], isError: false };
      },
      async close() {},
    };
    const caller = await createStdioMcpCaller({ env: { SIC_MCP_TIMEOUT_MS: "20" } }, { connect: async () => client });
    await assert.rejects(() => caller.listTools(), /listTools timed out after 20 ms/);
  });

  test("child stderr is forwarded with secrets redacted", () => {
    const key = `0x${"ab".repeat(32)}`;
    const written: string[] = [];
    const forward = redactedStderr({ SIC_PRIVATE_KEY: key }, (text) => written.push(text));
    forward(`worker failed with key ${key}\n`);
    forward(Buffer.from("plain line\n"));
    const out = written.join("");
    assert.equal(out, "worker failed with key [redacted]\nplain line\n");
    assert.ok(!out.includes(key));
  });

  test("child stderr is labeled with its signer and stays redacted", () => {
    const key = `0x${"ab".repeat(32)}`;
    const written: string[] = [];
    const forward = labeledStderr({ SIC_PRIVATE_KEY: key }, "poster", (text) => written.push(text));
    forward(`worker failed with key ${key}\nsecond line\n`);
    forward(Buffer.from("no newline"));
    const out = written.join("");
    assert.equal(out, "[mcp poster] worker failed with key [redacted]\n[mcp poster] second line\n[mcp poster] no newline");
    assert.ok(!out.includes(key));
  });

  test("proxy credentials (userinfo) never reach a log line", () => {
    const https = "http://proxy-user:s3cret-pass@proxy.example:8080";
    const socks = "socks5://proxy-user:s3cret-pass@proxy.example:1080";
    const out = redactEnvValues(`via ${https} then ${socks} then retried`, { HTTPS_PROXY: https, ALL_PROXY: socks });
    assert.ok(!out.includes("s3cret-pass"));
    assert.ok(!out.includes("proxy-user"));
    assert.match(out, /proxy\.example/);
  });

  test("the default command runs the pinned local sic-escrow-mcp, never npx", () => {
    const params = sicMcpServerParams();
    assert.ok(existsSync(sicMcpEntry()), sicMcpEntry());
    assert.match(sicMcpEntry(), /sic-escrow-mcp[\\/]dist[\\/]mcp\.js$/);
    assert.equal(params.command, process.execPath);
    assert.deepEqual(params.args, [sicMcpEntry()]);
    assert.ok(!JSON.stringify(params).includes("npx"));
  });

  test("the default 60000 ms is passed when SIC_MCP_TIMEOUT_MS is unset", async () => {
    let seen: number | undefined;
    const client: McpClientLike = {
      async listTools() {
        return { tools: [] };
      },
      async callTool(_params, _schema, options) {
        seen = options?.timeout;
        return { content: [], isError: false };
      },
      async close() {},
    };
    // env: "" pins the value so an ambient SIC_MCP_TIMEOUT_MS cannot leak in.
    const caller = await createStdioMcpCaller({ env: { SIC_MCP_TIMEOUT_MS: "" } }, { connect: async () => client });
    await caller.callTool("sic_config");
    assert.equal(seen, 60_000);
  });
});
