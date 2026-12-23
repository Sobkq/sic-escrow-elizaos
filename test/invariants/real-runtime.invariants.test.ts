// Invariant I9: the I1 probe on the real runtime - the pinned sic-escrow-mcp
// server over real stdio JSON-RPC, not a mock MCP. No chain, no keys: with the
// SIC_* pinned empty the server answers with isError, which is exactly the
// ambiguous outcome ("may have been sent") the cap must not forget.
import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";
import { guardedCall } from "../../src/guards.js";
import { SpendTracker } from "../../src/guards/spend.js";
import { createStdioMcpCaller, type McpToolResult } from "../../src/mcp.js";
import { isErrorKeepsReservation, LOCAL_CHAIN, tempDir, totalAfterOutcome, USDC } from "./helpers.js";

describe("I9: real MCP runtime", { concurrency: false }, () => {
  test("I9: an isError from the real server keeps the reservation", async (t) => {
    const dir = tempDir(t);
    const env: NodeJS.ProcessEnv = {
      SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"),
      SIC_MCP_TIMEOUT_MS: "60000",
      // Pinned empty so an ambient dev env cannot turn this into a real chain call.
      SIC_RPC_URL: "",
      SIC_ESCROW_ADDRESS: "",
      SIC_USDC_ADDRESS: "",
      SIC_PRIVATE_KEY: "",
      SIC_MCP_ALLOW_WRITES: "",
      SIC_MAINNET: "",
    };
    const caller = await createStdioMcpCaller({ env });
    try {
      const spend = new SpendTracker(env);
      const result = await guardedCall(
        caller,
        "sic_post_task",
        { spec: "invariant probe", amountUsdc: "1", inSeconds: "60" },
        { env, chainId: LOCAL_CHAIN, spend },
      );
      assert.equal(result.isError, true, "the real server refuses without RPC config");
      assert.equal(spend.total, USDC, "an isError from the real server keeps the reservation");
      assert.equal(new SpendTracker(env).total, USDC, "and the reservation is durable");
      // N9 (negative control): the base_sha rule on the same real result must break I9.
      const buggy = (outcome: McpToolResult): "release" | "settle" => (outcome.isError ? "release" : "settle");
      assert.equal(
        isErrorKeepsReservation(await totalAfterOutcome(buggy, result)),
        false,
        "a release-on-isError rule would forget the real server's ambiguous result",
      );
    } finally {
      await caller.close();
    }
  });
});
