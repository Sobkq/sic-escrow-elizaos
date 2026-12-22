// Unit tests for the SIC write actions (post/claim/submit/accept/refund) on a
// mock MCP caller: each action gets a happy path and a validation case. No
// server, no chain, no keys - the MCP server keeps its own dry-run default.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sicAcceptTaskAction } from "../src/actions/acceptTask.js";
import { sicClaimTaskAction } from "../src/actions/claimTask.js";
import { sicPostTaskAction } from "../src/actions/postTask.js";
import { sicRefundTaskAction } from "../src/actions/refundTask.js";
import { sicSubmitResultAction } from "../src/actions/submitResult.js";
import { sicMcpServerParams } from "../src/mcp.js";
import { sicPlugin } from "../src/plugin.js";
import { message, mockCaller, mockRuntime } from "./mock.js";

const ok = { text: '{"dryRun":true,"writesEnabled":false}', isError: false };

describe("SIC_POST_TASK action", { concurrency: false }, () => {
  const handler = sicPostTaskAction.handler;
  const validate = sicPostTaskAction.validate;

  test("posts a task with amountUsdc, inSeconds and worker", async () => {
    const caller = mockCaller(ok);
    const params = { spec: "fix the docs", amountUsdc: "1", inSeconds: "86400", worker: "0x00000000000000000000000000000000000000A1" };
    const result = await handler(mockRuntime(caller), message("post it"), undefined, { parameters: params });
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [
      { name: "sic_post_task", args: { spec: "fix the docs", amountUsdc: "1", inSeconds: "86400", worker: "0x00000000000000000000000000000000000000A1" } },
    ]);
  });

  test("rejects missing spec, double amount, double deadline or a bad worker without calling MCP", async () => {
    const caller = mockCaller(ok);
    const cases: Record<string, string>[] = [
      { amount: "1000000", inSeconds: "60" },
      { spec: "x", amount: "1000000", amountUsdc: "1", inSeconds: "60" },
      { spec: "x", amount: "1000000", deadline: "1893456000", inSeconds: "60" },
      { spec: "x", amount: "1000000", inSeconds: "60", worker: "not-an-address" },
      { spec: "x", amount: "0", inSeconds: "60" },
    ];
    for (const parameters of cases) {
      assert.equal(await validate(mockRuntime(caller), message(""), undefined, { parameters }), false, JSON.stringify(parameters));
      const result = await handler(mockRuntime(caller), message(""), undefined, { parameters });
      assert.equal(result.success, false);
    }
    assert.equal(caller.calls.length, 0);
  });
});

describe("SIC_CLAIM_TASK action", { concurrency: false }, () => {
  test("claims a task by id", async () => {
    const caller = mockCaller(ok);
    const result = await sicClaimTaskAction.handler(mockRuntime(caller), message("claim task 5"), undefined, { parameters: { taskId: "5" } });
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_claim", args: { taskId: "5" } }]);
  });

  test("rejects a missing task id without calling MCP", async () => {
    const caller = mockCaller(ok);
    assert.equal(await sicClaimTaskAction.validate(mockRuntime(caller), message("claim it"), undefined, undefined), false);
    const result = await sicClaimTaskAction.handler(mockRuntime(caller), message("claim it"), undefined, undefined);
    assert.equal(result.success, false);
    assert.equal(caller.calls.length, 0);
  });
});

describe("SIC_SUBMIT_RESULT action", { concurrency: false }, () => {
  test("submits a result for a task", async () => {
    const caller = mockCaller(ok);
    const parameters = { taskId: "3", result: "ipfs://Qm..." };
    const result = await sicSubmitResultAction.handler(mockRuntime(caller), message("submit"), undefined, { parameters });
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_submit", args: { taskId: "3", result: "ipfs://Qm..." } }]);
  });

  test("rejects a missing result without calling MCP", async () => {
    const caller = mockCaller(ok);
    const parameters = { taskId: "3" };
    assert.equal(await sicSubmitResultAction.validate(mockRuntime(caller), message(""), undefined, { parameters }), false);
    const result = await sicSubmitResultAction.handler(mockRuntime(caller), message(""), undefined, { parameters });
    assert.equal(result.success, false);
    assert.equal(caller.calls.length, 0);
  });
});

describe("SIC_ACCEPT_TASK action", { concurrency: false }, () => {
  test("accepts a task by id from parameters", async () => {
    const caller = mockCaller(ok);
    const result = await sicAcceptTaskAction.handler(mockRuntime(caller), message("accept"), undefined, { parameters: { taskId: "9" } });
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_accept", args: { taskId: "9" } }]);
  });

  test("rejects a non-numeric task id without calling MCP", async () => {
    const caller = mockCaller(ok);
    assert.equal(await sicAcceptTaskAction.validate(mockRuntime(caller), message("task abc"), undefined, undefined), false);
    assert.equal(caller.calls.length, 0);
  });
});

describe("SIC_REFUND_TASK action", { concurrency: false }, () => {
  test("refunds a task by id", async () => {
    const caller = mockCaller(ok);
    const result = await sicRefundTaskAction.handler(mockRuntime(caller), message("refund task 2"), undefined, { parameters: { taskId: "2" } });
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_refund", args: { taskId: "2" } }]);
  });

  test("rejects a missing task id without calling MCP", async () => {
    const caller = mockCaller(ok);
    assert.equal(await sicRefundTaskAction.validate(mockRuntime(caller), message("refund it"), undefined, undefined), false);
    const result = await sicRefundTaskAction.handler(mockRuntime(caller), message("refund it"), undefined, undefined);
    assert.equal(result.success, false);
    assert.equal(caller.calls.length, 0);
  });

  test("reports an MCP tool error as failure", async () => {
    const caller = mockCaller({ text: "TaskNotExpired", isError: true });
    const result = await sicRefundTaskAction.handler(mockRuntime(caller), message("refund task 2"), undefined, { parameters: { taskId: "2" } });
    assert.equal(result.success, false);
    assert.match(String(result.text), /TaskNotExpired/);
  });
});

describe("write actions - shared behaviour", { concurrency: false }, () => {
  test("plugin registers all fifteen actions and the MCP service", () => {
    const names = (sicPlugin.actions ?? []).map((action) => action.name);
    assert.deepEqual(names, [
      "SIC_READ_TASK",
      "SIC_LIST_TASKS",
      "SIC_QUOTE",
      "SIC_CONFIG",
      "SIC_PREVIEW_RESOLVE",
      "SIC_POST_TASK",
      "SIC_ASSIGN_WORKER",
      "SIC_CLAIM_TASK",
      "SIC_SUBMIT_RESULT",
      "SIC_ACCEPT_TASK",
      "SIC_DISPUTE_TASK",
      "SIC_REFUND_TASK",
      "SIC_CANCEL_TASK",
      "SIC_FINALIZE_TASK",
      "SIC_RESOLVE_DISPUTE",
    ]);
    assert.equal(sicPlugin.services?.[0]?.serviceType, "sic_mcp");
  });

  test("stdio params never inject write flags or a private key", () => {
    const saved = { writes: process.env.SIC_MCP_ALLOW_WRITES, key: process.env.SIC_PRIVATE_KEY };
    delete process.env.SIC_MCP_ALLOW_WRITES;
    delete process.env.SIC_PRIVATE_KEY;
    try {
      const params = sicMcpServerParams({ env: {} });
      assert.equal(params.env?.SIC_MCP_ALLOW_WRITES, undefined);
      assert.equal(params.env?.SIC_PRIVATE_KEY, undefined);
    } finally {
      if (saved.writes !== undefined) process.env.SIC_MCP_ALLOW_WRITES = saved.writes;
      if (saved.key !== undefined) process.env.SIC_PRIVATE_KEY = saved.key;
    }
  });
});
