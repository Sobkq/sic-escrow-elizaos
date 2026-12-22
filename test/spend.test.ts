// Total spend cap (SIC_MCP_MAX_TOTAL_USDC, default 10) and the optional JSONL
// ledger (SIC_SPEND_LEDGER): a compromised or just chatty agent must not be
// able to post tasks forever just because every single task is under the
// per-task cap. Mock caller and a temp ledger only: no server, no chain, no keys.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { guardedCall, SpendTracker, totalSpendCapBaseUnits } from "../src/guards.js";
import { mockCaller } from "./mock.js";

const LOCAL = async () => 31337;
const REAL = { text: '{"dryRun":false,"tx":"0x1"}', isError: false };
const DRY = { text: '{"dryRun":true,"tx":null}', isError: false };

function post(caller: ReturnType<typeof mockCaller>, spend: SpendTracker, args: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
  return guardedCall(caller, "sic_post_task", args, { env, chainId: LOCAL, spend });
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sic-spend-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("total spend cap (SIC_MCP_MAX_TOTAL_USDC, default 10)", { concurrency: false }, () => {
  test("total spend: a post over the running 10 USDC cap is refused", async () => {
    const caller = mockCaller(REAL);
    const spend = new SpendTracker({});
    await post(caller, spend, { amountUsdc: "5" });
    await post(caller, spend, { amountUsdc: "5" });
    assert.equal(spend.total, 10_000_000n);
    await assert.rejects(() => post(caller, spend, { amountUsdc: "1" }), /total spend 10\.000000/);
    assert.equal(caller.calls.length, 2);
  });

  test("total spend: SIC_MCP_MAX_TOTAL_USDC overrides the default", async () => {
    const caller = mockCaller(REAL);
    const env = { SIC_MCP_MAX_TOTAL_USDC: "2" };
    const spend = new SpendTracker(env);
    await post(caller, spend, { amountUsdc: "2" }, env);
    await assert.rejects(() => post(caller, spend, { amountUsdc: "0.5" }, env), /would exceed SIC_MCP_MAX_TOTAL_USDC 2\.000000/);
  });

  test("total spend: a dry-run post is not counted", async () => {
    const dry = mockCaller(DRY);
    const spend = new SpendTracker({});
    await post(dry, spend, { amountUsdc: "5" });
    await post(dry, spend, { amountUsdc: "5" });
    assert.equal(spend.total, 0n);
    const real = mockCaller(REAL);
    await post(real, spend, { amountUsdc: "6" }, { SIC_MCP_MAX_TASK_USDC: "6" });
    assert.equal(spend.total, 6_000_000n);
  });

  test("total spend: a failed post is not counted", async () => {
    const caller = mockCaller({ text: "insufficient funds", isError: true });
    const spend = new SpendTracker({});
    await post(caller, spend, { amountUsdc: "5" });
    assert.equal(spend.total, 0n);
  });

  test("total spend: the JSONL ledger survives a restart", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"), SIC_MCP_MAX_TASK_USDC: "6" };
    const first = new SpendTracker(env);
    await post(mockCaller(REAL), first, { amountUsdc: "6" }, env);

    const restarted = new SpendTracker(env);
    assert.equal(restarted.total, 6_000_000n);
    await assert.rejects(() => post(mockCaller(REAL), restarted, { amountUsdc: "6" }, env), /total spend/);

    const lines = readFileSync(env.SIC_SPEND_LEDGER, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    assert.equal(entry.tool, "sic_post_task");
    assert.equal(entry.amount, "6000000");
    assert.equal(typeof entry.ts, "string");
  });

  test("total spend: an unreadable ledger refuses to spend (fail closed)", (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    writeFileSync(file, "not json\n");
    assert.throws(() => new SpendTracker({ SIC_SPEND_LEDGER: file }), /Total spend is unknown/);
    writeFileSync(file, '{"amount":"1"}\n{"ts":"x"}\n');
    assert.throws(() => new SpendTracker({ SIC_SPEND_LEDGER: file }), /no valid amount/);
  });

  test("total spend: a malformed SIC_MCP_MAX_TOTAL_USDC fails closed", () => {
    assert.throws(() => totalSpendCapBaseUnits({ SIC_MCP_MAX_TOTAL_USDC: "abc" }), /must be a decimal USDC amount/);
    assert.throws(() => new SpendTracker({}).assertWithin(1n, { SIC_MCP_MAX_TOTAL_USDC: "-5" }), /must be a decimal USDC amount/);
  });
});
