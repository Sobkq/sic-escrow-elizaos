// End-to-end path: an action handler resolves the real SicMcpService from the
// runtime, the service applies the client-side guards, and only then does the
// call reach the mock MCP caller. No server, no chain, no keys.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { HandlerOptions, IAgentRuntime } from "@elizaos/core";
import { sicAcceptTaskAction } from "../src/actions/acceptTask.js";
import { sicPostTaskAction } from "../src/actions/postTask.js";
import { SIC_MCP_SERVICE, SicMcpService } from "../src/service.js";
import { message, mockCaller, mockServiceRuntime } from "./mock.js";

const LOCAL = async () => 31337;
const withParams = (parameters: Record<string, unknown>) => ({ parameters }) as unknown as HandlerOptions;

describe("e2e: action -> service -> guards -> caller", { concurrency: false }, () => {
  test("the action reaches the caller through the real SicMcpService", async () => {
    const caller = mockCaller({ text: '{"status":"ok"}', isError: false });
    const runtime = mockServiceRuntime(caller, { env: {}, chainId: LOCAL });
    assert.ok(runtime.getService(SIC_MCP_SERVICE) instanceof SicMcpService);
    const result = await sicAcceptTaskAction.handler(runtime, message("accept task 7"), undefined, withParams({ taskId: "7" }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_accept", args: { taskId: "7" } }]);
  });

  test("a foreign service under sic_mcp is refused: the action never calls it", async () => {
    const calls: string[] = [];
    const fake = {
      callTool: async (name: string) => {
        calls.push(name);
        return { text: "unguarded", isError: false };
      },
    };
    const runtime = {
      getService: (serviceType: string) => (serviceType === SIC_MCP_SERVICE ? fake : null),
    } as unknown as IAgentRuntime;
    const result = await sicAcceptTaskAction.handler(runtime, message("accept task 7"), undefined, withParams({ taskId: "7" }));
    assert.equal(result.success, false);
    assert.match(String(result.text), /not a SicMcpService/);
    assert.deepEqual(calls, []);
  });

  test("the spend cap refuses an over-cap post before the caller", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const runtime = mockServiceRuntime(caller, { env: {}, chainId: LOCAL });
    const result = await sicPostTaskAction.handler(
      runtime,
      message(""),
      undefined,
      withParams({ spec: "x", amountUsdc: "6", inSeconds: "60" }),
    );
    assert.equal(result.success, false);
    assert.match(String(result.text), /Refusing to post/);
    assert.equal(caller.calls.length, 0);
  });

  test("the mainnet gate refuses a write on 8453 without SIC_MAINNET", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const runtime = mockServiceRuntime(caller, { env: {}, chainId: async () => 8453 });
    const result = await sicAcceptTaskAction.handler(runtime, message(""), undefined, withParams({ taskId: "1" }));
    assert.equal(result.success, false);
    assert.match(String(result.text), /SIC_MAINNET=true/);
    assert.equal(caller.calls.length, 0);
  });

  test("a caller error carrying SIC_RPC_URL is redacted before the action result", async () => {
    const rpcKey = "AbCdEf0123456789";
    const rpc = `https://base-mainnet.g.alchemy.com/v2/${rpcKey}`;
    const caller = mockCaller(() => {
      throw new Error(`transport failed for ${rpc}`);
    });
    const runtime = mockServiceRuntime(caller, { env: { SIC_RPC_URL: rpc }, chainId: LOCAL });
    const result = await sicAcceptTaskAction.handler(runtime, message(""), undefined, withParams({ taskId: "1" }));
    assert.equal(result.success, false);
    assert.ok(!String(result.text).includes(rpcKey), String(result.text));
    assert.ok(String(result.text).includes("base-mainnet.g.alchemy.com"), String(result.text));
  });
});
