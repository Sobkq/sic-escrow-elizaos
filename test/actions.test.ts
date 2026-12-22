// Unit tests for the full action map (15 actions) on a mock MCP caller: each
// SIC action gets a happy path and a validation case where it has parameters.
// No server, no chain, no keys - the MCP server keeps its own dry-run default.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sicAcceptTaskAction } from "../src/actions/acceptTask.js";
import { sicAssignWorkerAction } from "../src/actions/assignWorker.js";
import { sicCancelTaskAction } from "../src/actions/cancelTask.js";
import { sicConfigAction } from "../src/actions/config.js";
import { sicDisputeTaskAction } from "../src/actions/disputeTask.js";
import { sicFinalizeTaskAction } from "../src/actions/finalizeTask.js";
import { sicListTasksAction } from "../src/actions/listTasks.js";
import { sicPreviewResolveAction } from "../src/actions/previewResolve.js";
import { sicQuoteAction } from "../src/actions/quote.js";
import { sicResolveDisputeAction } from "../src/actions/resolveDispute.js";
import { sicSubmitResultAction } from "../src/actions/submitResult.js";
import { sicPlugin } from "../src/plugin.js";
import { message, mockCaller, mockRuntime } from "./mock.js";
import type { HandlerOptions } from "@elizaos/core";

const ok = { text: '{"dryRun":true,"writesEnabled":false}', isError: false };
const WORKER = "0x00000000000000000000000000000000000000A1";
const withParams = (parameters: Record<string, unknown>) => ({ parameters }) as unknown as HandlerOptions;

const EXPECTED_ACTIONS = [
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
];

describe("read-only actions", { concurrency: false }, () => {
  test("SIC_CONFIG calls sic_config with no arguments", async () => {
    const caller = mockCaller(ok);
    const result = await sicConfigAction.handler(mockRuntime(caller), message("config"), undefined, undefined);
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_config", args: {} }]);
  });

  test("SIC_LIST_TASKS calls sic_list_tasks with no arguments", async () => {
    const caller = mockCaller(ok);
    const result = await sicListTasksAction.handler(mockRuntime(caller), message("list tasks"), undefined, undefined);
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_list_tasks", args: {} }]);
  });

  test("SIC_QUOTE passes amount through", async () => {
    const caller = mockCaller(ok);
    const result = await sicQuoteAction.handler(mockRuntime(caller), message("quote"), undefined, withParams({ amount: "1000000" }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_quote", args: { amount: "1000000" } }]);
  });

  test("SIC_QUOTE passes amountUsdc through", async () => {
    const caller = mockCaller(ok);
    await sicQuoteAction.handler(mockRuntime(caller), message("quote"), undefined, withParams({ amountUsdc: "0.5" }));
    assert.deepEqual(caller.calls, [{ name: "sic_quote", args: { amountUsdc: "0.5" } }]);
  });

  test("SIC_QUOTE rejects both, none or a malformed amount without calling MCP", async () => {
    const caller = mockCaller(ok);
    for (const parameters of [{ amount: "1", amountUsdc: "1" }, {}, { amount: "0" }, { amountUsdc: "abc" }, { amountUsdc: "0" }, { amountUsdc: "0.1234567" }]) {
      assert.equal(await sicQuoteAction.validate(mockRuntime(caller), message(""), undefined, withParams(parameters)), false, JSON.stringify(parameters));
      const result = await sicQuoteAction.handler(mockRuntime(caller), message(""), undefined, withParams(parameters));
      assert.equal(result.success, false);
    }
    assert.equal(caller.calls.length, 0);
  });

  test("SIC_PREVIEW_RESOLVE sends taskId and workerShareBps as the server's workerBps", async () => {
    const caller = mockCaller(ok);
    const result = await sicPreviewResolveAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "4", workerShareBps: "2500" }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_preview_resolve", args: { taskId: "4", workerBps: "2500" } }]);
  });

  test("SIC_PREVIEW_RESOLVE rejects a missing task id or out-of-range bps without calling MCP", async () => {
    const caller = mockCaller(ok);
    for (const parameters of [{ workerShareBps: "5000" }, { taskId: "4" }, { taskId: "4", workerShareBps: "10001" }, { taskId: "4", workerShareBps: "abc" }]) {
      assert.equal(await sicPreviewResolveAction.validate(mockRuntime(caller), message(""), undefined, withParams(parameters)), false, JSON.stringify(parameters));
      const result = await sicPreviewResolveAction.handler(mockRuntime(caller), message(""), undefined, withParams(parameters));
      assert.equal(result.success, false);
    }
    assert.equal(caller.calls.length, 0);
  });
});

describe("write actions", { concurrency: false }, () => {
  test("SIC_DISPUTE_TASK sends taskId and reason", async () => {
    const caller = mockCaller(ok);
    const result = await sicDisputeTaskAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "2", reason: "late delivery" }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_dispute", args: { taskId: "2", reason: "late delivery" } }]);
  });

  test("SIC_DISPUTE_TASK rejects a missing reason without calling MCP", async () => {
    const caller = mockCaller(ok);
    assert.equal(await sicDisputeTaskAction.validate(mockRuntime(caller), message("task 2"), undefined, undefined), false);
    const result = await sicDisputeTaskAction.handler(mockRuntime(caller), message("task 2"), undefined, undefined);
    assert.equal(result.success, false);
    assert.equal(caller.calls.length, 0);
  });

  test("SIC_DISPUTE_TASK rejects a 0x reason that is not a full bytes32 hash", async () => {
    const caller = mockCaller(ok);
    for (const reason of ["0x1234", `0x${"zz".repeat(32)}`, "0x"]) {
      assert.equal(await sicDisputeTaskAction.validate(mockRuntime(caller), message(""), undefined, withParams({ taskId: "2", reason })), false, reason);
      assert.equal((await sicDisputeTaskAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "2", reason }))).success, false, reason);
    }
    assert.equal(caller.calls.length, 0);
    // Free text and a full 32-byte hash still pass.
    for (const reason of ["late delivery", `0x${"ab".repeat(32)}`]) {
      assert.equal((await sicDisputeTaskAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "2", reason }))).success, true, reason);
    }
    assert.equal(caller.calls.length, 2);
  });

  test("SIC_SUBMIT_RESULT rejects a 0x result that is not a full bytes32 hash", async () => {
    const caller = mockCaller(ok);
    for (const result of ["0xdeadbeef", "0X12"]) {
      assert.equal(await sicSubmitResultAction.validate(mockRuntime(caller), message(""), undefined, withParams({ taskId: "3", result })), false, result);
      assert.equal((await sicSubmitResultAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "3", result }))).success, false, result);
    }
    assert.equal(caller.calls.length, 0);
    // Free text and a full 32-byte hash still pass.
    for (const result of ["done", `0x${"ab".repeat(32)}`]) {
      assert.equal((await sicSubmitResultAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "3", result }))).success, true, result);
    }
    assert.equal(caller.calls.length, 2);
  });

  test("SIC_CANCEL_TASK calls sic_cancel with the taskId parameter", async () => {
    const caller = mockCaller(ok);
    const result = await sicCancelTaskAction.handler(mockRuntime(caller), message("cancel"), undefined, withParams({ taskId: "3" }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_cancel", args: { taskId: "3" } }]);
  });

  test("Do NOT accept task 5: taskId is never parsed from the message text", async () => {
    const caller = mockCaller(ok);
    const result = await sicAcceptTaskAction.handler(mockRuntime(caller), message("Do NOT accept task 5"), undefined, undefined);
    assert.equal(result.success, false);
    assert.match(String(result.text), /task id/);
    assert.equal(caller.calls.length, 0);
  });

  test("SIC_FINALIZE_TASK calls sic_finalize", async () => {
    const caller = mockCaller(ok);
    const result = await sicFinalizeTaskAction.handler(mockRuntime(caller), message("finalize 8"), undefined, withParams({ taskId: "8" }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_finalize", args: { taskId: "8" } }]);
  });

  test("SIC_RESOLVE_DISPUTE sends workerShareBps as a number", async () => {
    const caller = mockCaller(ok);
    const result = await sicResolveDisputeAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "9", workerShareBps: "5000" }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_resolve", args: { taskId: "9", workerShareBps: 5000 } }]);
  });

  test("SIC_RESOLVE_DISPUTE rejects an invalid share without calling MCP", async () => {
    const caller = mockCaller(ok);
    for (const parameters of [{ taskId: "9" }, { taskId: "9", workerShareBps: "10001" }, { taskId: "9", workerShareBps: "-1" }]) {
      assert.equal(await sicResolveDisputeAction.validate(mockRuntime(caller), message(""), undefined, withParams(parameters)), false, JSON.stringify(parameters));
      const result = await sicResolveDisputeAction.handler(mockRuntime(caller), message(""), undefined, withParams(parameters));
      assert.equal(result.success, false);
    }
    assert.equal(caller.calls.length, 0);
  });

  test("SIC_ASSIGN_WORKER sends taskId and the worker address", async () => {
    const caller = mockCaller(ok);
    const result = await sicAssignWorkerAction.handler(mockRuntime(caller), message(""), undefined, withParams({ taskId: "5", worker: WORKER }));
    assert.equal(result.success, true);
    assert.deepEqual(caller.calls, [{ name: "sic_assign_worker", args: { taskId: "5", worker: WORKER } }]);
  });

  test("SIC_ASSIGN_WORKER rejects a bad address without calling MCP", async () => {
    const caller = mockCaller(ok);
    for (const parameters of [{ taskId: "5" }, { taskId: "5", worker: "not-an-address" }, { worker: WORKER }]) {
      assert.equal(await sicAssignWorkerAction.validate(mockRuntime(caller), message(""), undefined, withParams(parameters)), false, JSON.stringify(parameters));
      const result = await sicAssignWorkerAction.handler(mockRuntime(caller), message(""), undefined, withParams(parameters));
      assert.equal(result.success, false);
    }
    assert.equal(caller.calls.length, 0);
  });
});

describe("action map", { concurrency: false }, () => {
  test("plugin registers exactly the 15 SIC actions and the MCP service", () => {
    assert.deepEqual((sicPlugin.actions ?? []).map((action) => action.name), EXPECTED_ACTIONS);
    assert.equal(sicPlugin.services?.[0]?.serviceType, "sic_mcp");
  });

  test("every action fails cleanly when the SIC MCP service is not registered", async () => {
    const parameters = {
      taskId: "1",
      spec: "x",
      amount: "1000000",
      inSeconds: "60",
      result: "done",
      reason: "late",
      worker: WORKER,
      workerShareBps: "5000",
    };
    for (const action of sicPlugin.actions ?? []) {
      const result = await action.handler(mockRuntime(null), message("task 1"), undefined, withParams(parameters));
      assert.equal(result.success, false, action.name);
      assert.match(String(result.text), /not registered/, action.name);
    }
  });
});
