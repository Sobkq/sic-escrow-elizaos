// Lifecycle test for SicMcpService: stopping the service must close the MCP
// client (otherwise the `npx sic-escrow-mcp` child process leaks). Mock only.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SicMcpService } from "../src/service.js";
import { mockCaller, mockRuntime } from "./mock.js";

describe("SicMcpService lifecycle", { concurrency: false }, () => {
  test("after a timeout the next call creates a new MCP client (no auto-retry)", async () => {
    let connects = 0;
    const clients: Array<{ calls: number; closed: number }> = [];
    const service = (await SicMcpService.start(mockRuntime(null), { env: {} }, {
      connect: async () => {
        const idx = connects++;
        const state = { calls: 0, closed: 0 };
        clients.push(state);
        return {
          async listTools() { return { tools: [] }; },
          async callTool(params: { name: string }) {
            state.calls += 1;
            if (idx === 0) throw new Error("MCP callTool timed out after 1 ms");
            return { content: [{ type: "text", text: `ok:${params.name}` }], isError: false };
          },
          async close() { state.closed += 1; },
        };
      },
    })) as SicMcpService;

    await assert.rejects(() => service.callTool("sic_read_task", { taskId: "1" }), /timed out/);
    const result = await service.callTool("sic_read_task", { taskId: "1" });
    assert.deepEqual(result, { text: "ok:sic_read_task", isError: false });
    assert.equal(connects, 2, "a fresh client is created for the next call");
    assert.equal(clients[0].calls, 1, "the failed call is not retried automatically");
    assert.equal(clients[1].calls, 1);
    assert.equal(clients[0].closed, 1, "broken client is closed");
  });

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
