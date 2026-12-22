// Call timeout: SIC_MCP_TIMEOUT_MS (default 60 s) must reach client.callTool,
// connect and listTools. The client is a fake, so no server or slow stdio round
// trip is involved.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  createStdioMcpCaller,
  DEFAULT_MCP_TIMEOUT_MS,
  mcpChildEnv,
  mcpTimeoutMs,
  redactedStderr,
  SIC_CHILD_ENV,
  sicMcpEntry,
  sicMcpServerParams,
  type McpClientLike,
} from "../src/mcp.js";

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

  test("mcp-smoke forwards the plugin's child env, never process.env", () => {
    const smoke = readFileSync(new URL("../scripts/mcp-smoke.mjs", import.meta.url), "utf8");
    assert.match(smoke, /mcpChildEnv/);
    assert.doesNotMatch(smoke, /Object\.entries\(process\.env\)/);
    assert.ok(SIC_CHILD_ENV.has("SIC_RPC_URL"));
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
