// Invariant I8 (slice S3): a settle failure after a successful transaction
// must not turn the success into an unlabelled failure - the agent would retry
// the post and spend twice. Real SpendTracker and a real ledger file that turns
// unreadable between the reserve and the settle; only the MCP caller is a mock.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import type { HandlerOptions } from "@elizaos/core";
import { sicPostTaskAction } from "../../src/actions/postTask.js";
import { guardedCall } from "../../src/guards.js";
import { SpendTracker } from "../../src/guards/spend.js";
import { message, mockCaller, mockServiceRuntime } from "../mock.js";
import { LOCAL_CHAIN, tempDir, USDC } from "./helpers.js";

const SENT = { text: '{"taskId":"42","tx":"0xabc"}', isError: false };

/** Caller whose tx succeeds, but which corrupts the ledger before the outcome is recorded. */
function corruptingCaller(file: string) {
  return mockCaller(() => {
    writeFileSync(file, "corrupted by a crash\n");
    return SENT;
  });
}

describe("I8: settle after a successful transaction", { concurrency: false }, () => {
  test("I8: a settle failure keeps the success, the task id and warns about the ledger", async (t) => {
    const file = path.join(tempDir(t), "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const spend = new SpendTracker(env);
    const result = await guardedCall(corruptingCaller(file), "sic_post_task", { amountUsdc: "1" }, {
      env,
      chainId: LOCAL_CHAIN,
      spend,
    });
    assert.equal(result.isError, false, "the successful transaction is not reported as a failure");
    assert.match(result.text, /"taskId":"42"/, "the agent still sees the task id");
    assert.match(result.text, /WARNING: the spend ledger could not record this settle/);
    assert.equal(spend.total, USDC, "the amount stays counted");
  });

  test("I8 (agent path): the action returns success with the warning, not a failure without taskId", async (t) => {
    const file = path.join(tempDir(t), "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const runtime = mockServiceRuntime(corruptingCaller(file), { env, chainId: LOCAL_CHAIN, spend: new SpendTracker(env) });
    const options = { parameters: { spec: "x", amountUsdc: "1", inSeconds: "60" } } as unknown as HandlerOptions;
    const result = await sicPostTaskAction.handler(runtime, message("post it"), undefined, options);
    assert.equal(result.success, true);
    assert.match(String(result.text), /"taskId":"42"/, "the agent keeps the task id");
    assert.match(String(result.text), /WARNING: the spend ledger could not record this settle/);
  });
});
