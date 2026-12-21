// Lifecycle test for SicMcpService: stopping the service must close the MCP
// client (otherwise the `npx sic-escrow-mcp` child process leaks). Mock only.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SicMcpService } from "../src/service.js";
import { mockCaller, mockRuntime } from "./mock.js";

describe("SicMcpService lifecycle", { concurrency: false }, () => {
  test("stop() closes the MCP client", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller);
    await service.stop();
    assert.equal(caller.closeCount(), 1);
  });

  test("stop() is idempotent: the client is closed once", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller);
    await service.stop();
    await service.stop();
    assert.equal(caller.closeCount(), 1);
  });

  test("callTool delegates to the connected caller", async () => {
    const caller = mockCaller({ text: "task 1", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller);
    const result = await service.callTool("sic_read_task", { taskId: "1" });
    assert.deepEqual(result, { text: "task 1", isError: false });
    assert.deepEqual(caller.calls, [{ name: "sic_read_task", args: { taskId: "1" } }]);
  });

  test("callTool after stop() fails instead of using a closed client", async () => {
    const caller = mockCaller({ text: "ok", isError: false });
    const service = new SicMcpService(mockRuntime(caller), caller);
    await service.stop();
    await assert.rejects(() => service.callTool("sic_read_task", { taskId: "1" }), /not connected/);
    assert.equal(caller.calls.length, 0);
  });
});
