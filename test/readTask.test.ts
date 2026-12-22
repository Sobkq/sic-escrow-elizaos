// Unit test for the SIC_READ_TASK handler on a mock MCP caller - no LLM, no
// server, no chain. The integration smoke against the real MCP server is
// scripts/mcp-smoke.mjs (run: npm run smoke:mcp).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sicReadTaskAction } from "../src/actions/readTask.js";
import { SIC_MCP_SERVICE } from "../src/service.js";
import { message, mockCaller, mockRuntime } from "./mock.js";

const handler = sicReadTaskAction.handler;
const validate = sicReadTaskAction.validate;

describe("SIC_READ_TASK action", { concurrency: false }, () => {
  test("reads a task by id through the MCP service", async () => {
    const caller = mockCaller({ text: '{"id":"7","status":"Submitted"}', isError: false });
    const result = await handler(mockRuntime(caller), message("read task 7"), undefined, { parameters: { taskId: "7" } });
    assert.equal(result.success, true);
    assert.match(String(result.text), /Submitted/);
    assert.deepEqual(caller.calls, [{ name: "sic_read_task", args: { taskId: "7" } }]);
  });

  test("takes taskId from action parameters", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    await handler(mockRuntime(caller), message("show me the task"), undefined, { parameters: { taskId: "12" } });
    assert.deepEqual(caller.calls[0]?.args, { taskId: "12" });
  });

  test("rejects a missing or invalid task id without calling MCP", async () => {
    const caller = mockCaller({ text: "never", isError: false });
    const result = await handler(mockRuntime(caller), message("read task 0"), undefined, { parameters: { taskId: "0" } });
    assert.equal(result.success, false);
    assert.equal(caller.calls.length, 0);
    assert.equal(await validate(mockRuntime(caller), message("hello"), undefined, undefined), false);
  });

  test("reports an MCP tool error as failure", async () => {
    const caller = mockCaller({ text: "Set SIC_RPC_URL, SIC_ESCROW_ADDRESS, and SIC_USDC_ADDRESS.", isError: true });
    const result = await handler(mockRuntime(caller), message("task 3"), undefined, { parameters: { taskId: "3" } });
    assert.equal(result.success, false);
    assert.match(String(result.text), /SIC_RPC_URL/);
  });

  test("fails cleanly when the service is not registered", async () => {
    const result = await handler(mockRuntime(null), message("task 3"), undefined, { parameters: { taskId: "3" } });
    assert.equal(result.success, false);
    assert.match(String(result.text), /not registered/);
  });

  test("plugin registers the read action and the MCP service without an LLM runtime", async () => {
    const { sicPlugin } = await import("../src/plugin.js");
    assert.equal(sicPlugin.actions?.[0]?.name, "SIC_READ_TASK");
    assert.equal(sicPlugin.services?.[0]?.serviceType, SIC_MCP_SERVICE);
  });
});
