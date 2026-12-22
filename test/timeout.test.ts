// Call timeout: SIC_MCP_TIMEOUT_MS (default 60 s) must reach client.callTool.
// The client is a fake, so no server or slow stdio round trip is involved.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createStdioMcpCaller, DEFAULT_MCP_TIMEOUT_MS, mcpTimeoutMs, type McpClientLike } from "../src/mcp.js";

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
