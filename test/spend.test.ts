// Total spend cap (SIC_MCP_MAX_TOTAL_USDC, default 10) and the optional JSONL
// ledger (SIC_SPEND_LEDGER): a compromised or just chatty agent must not be
// able to post tasks forever just because every single task is under the
// per-task cap. Mock caller and a temp ledger only: no server, no chain, no keys.
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

  test("total spend: an isError post stays counted (the server may have sent it)", async () => {
    const caller = mockCaller({ text: "insufficient funds", isError: true });
    const spend = new SpendTracker({});
    await post(caller, spend, { amountUsdc: "5" });
    assert.equal(spend.total, 5_000_000n);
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
    assert.equal(lines.length, 2);
    const entry = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    assert.equal(entry.kind, "reserve");
    assert.equal(entry.tool, "sic_post_task");
    assert.equal(entry.amount, "6000000");
    assert.equal(typeof entry.ts, "string");
    assert.equal((JSON.parse(lines[1] ?? "") as Record<string, unknown>).kind, "settle");
  });

  test("total spend: an unreadable ledger degrades - writes disabled, read-only still works", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    writeFileSync(file, "not json\n");
    const broken = new SpendTracker({ SIC_SPEND_LEDGER: file });
    assert.equal(broken.degraded, true);
    await assert.rejects(() => broken.reserve(1_000_000n), /writes disabled/);
    // A read-only tool never touches the spend tracker, so the service keeps working.
    const read = await guardedCall(mockCaller(REAL), "sic_config", {}, { env: { SIC_SPEND_LEDGER: file }, spend: broken });
    assert.equal(read.isError, false);

    writeFileSync(file, '{"amount":"1"}\n{"ts":"x"}\n');
    assert.equal(new SpendTracker({ SIC_SPEND_LEDGER: file }).degraded, true);
  });

  test("total spend: a malformed SIC_MCP_MAX_TOTAL_USDC fails closed", () => {
    assert.throws(() => totalSpendCapBaseUnits({ SIC_MCP_MAX_TOTAL_USDC: "abc" }), /must be a decimal USDC amount/);
    assert.throws(() => totalSpendCapBaseUnits({ SIC_MCP_MAX_TOTAL_USDC: "-5" }), /must be a decimal USDC amount/);
  });

  test("parallel post: 6 x 5 USDC against a 10 USDC total cap passes at most 2", async () => {
    const caller = mockCaller(REAL);
    const spend = new SpendTracker({});
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => post(caller, spend, { amountUsdc: "5" })));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
    assert.equal(spend.total, 10_000_000n);
    assert.equal(caller.calls.length, 2);
  });

  test("parallel post: two trackers on one ledger (two processes) never exceed the cap", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const first = new SpendTracker(env);
    const second = new SpendTracker(env);
    const callers = [mockCaller(REAL), mockCaller(REAL)];
    const trackers = [first, second];
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => post(callers[index % 2]!, trackers[index % 2]!, { amountUsdc: "5" }, env)),
    );
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
    assert.ok(first.total <= 10_000_000n && second.total <= 10_000_000n);
    assert.ok(new SpendTracker(env).total <= 10_000_000n);
    assert.equal(readFileSync(env.SIC_SPEND_LEDGER, "utf8").trim().split("\n").length, 4, "2 reserves + 2 settles");
  });

  test("unknown spend: a transport error after the call keeps the reservation", async () => {
    const failing = mockCaller(() => {
      throw new Error("socket hang up");
    });
    const spend = new SpendTracker({});
    await assert.rejects(() => post(failing, spend, { amountUsdc: "5" }), /socket hang up/);
    assert.equal(spend.total, 5_000_000n, "an unconfirmed spend still counts");
    // The retry cannot push the total over the cap.
    await assert.rejects(
      () => post(mockCaller(REAL), spend, { amountUsdc: "6" }, { SIC_MCP_MAX_TASK_USDC: "10" }),
      /would exceed/,
    );
  });

  test("unknown spend: a reservation survives a crash and still counts after restart", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const crashed = new SpendTracker(env);
    const reservation = await crashed.reserve(5_000_000n);
    assert.equal(reservation.amount, 5_000_000n); // never settled: the process "crashed" here
    const restarted = new SpendTracker(env);
    assert.equal(restarted.total, 5_000_000n);
  });

  test("unknown spend: an isError result survives a restart (never under-counted)", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const spend = new SpendTracker(env);
    await post(mockCaller({ text: "receipt timeout", isError: true }), spend, { amountUsdc: "5" }, env);
    assert.equal(spend.total, 5_000_000n);
    assert.equal(new SpendTracker(env).total, 5_000_000n);
  });

  /** One ledger write that writes only half the line (and then either finishes or throws). */
  function halfWrite(realWrite: typeof fs.writeSync, onSecondCall: "complete" | "throw"): typeof fs.writeSync {
    let calls = 0;
    return ((fd: number, data: string | Buffer, ...rest: unknown[]) => {
      const text = typeof data === "string" ? data : data.toString("utf8");
      if (text.includes('"kind":"reserve"')) {
        calls += 1;
        const half = Math.floor(text.length / 2);
        if (calls === 1) return typeof data === "string" ? realWrite(fd, text.slice(0, half)) : realWrite(fd, data, 0, half);
        if (onSecondCall === "throw") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return (realWrite as (...args: unknown[]) => number)(fd, data, ...rest);
    }) as typeof fs.writeSync;
  }

  test("ledger: a short write is completed, never a torn line", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const realWrite = fs.writeSync;
    fs.writeSync = halfWrite(realWrite, "complete");
    syncBuiltinESMExports();
    try {
      await new SpendTracker(env).reserve(1_000_000n);
    } finally {
      fs.writeSync = realWrite;
      syncBuiltinESMExports();
    }
    const restarted = new SpendTracker(env);
    assert.equal(restarted.degraded, false, "the ledger is readable: the half line was completed");
    assert.equal(restarted.total, 1_000_000n);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal((JSON.parse(lines[0] ?? "") as Record<string, unknown>).kind, "reserve");
  });

  test("ledger: a failed write is rolled back, the ledger stays readable", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const realWrite = fs.writeSync;
    fs.writeSync = halfWrite(realWrite, "throw");
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => new SpendTracker(env).reserve(1_000_000n), /could not be written/);
    } finally {
      fs.writeSync = realWrite;
      syncBuiltinESMExports();
    }
    const restarted = new SpendTracker(env);
    assert.equal(restarted.degraded, false, "the partial line is rolled back");
    assert.equal(restarted.total, 0n);
    assert.equal(readFileSync(file, "utf8"), "", "no torn bytes are left in the ledger");
  });

  test("settle: after a ledger failure the same reservation is retried once the ledger is repaired", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const spend = new SpendTracker(env);
    const reservation = await spend.reserve(5_000_000n);
    const intact = readFileSync(file, "utf8");
    writeFileSync(file, "corrupted by a crash\n");
    await assert.rejects(() => reservation.settle(), /unreadable/);
    assert.equal(spend.degraded, true);
    writeFileSync(file, intact); // the operator repairs the ledger
    await reservation.settle();
    assert.equal(spend.degraded, false, "a readable ledger re-enables writes");
    assert.equal(spend.total, 5_000_000n);
    const restarted = new SpendTracker(env);
    assert.equal(restarted.degraded, false);
    assert.equal(restarted.total, 5_000_000n, "the retried settle is durable");
    await assert.rejects(() => reservation.settle(), /already finalized/, "a durable outcome is final");
  });

  test("ledger: an explicit kind:\"spend\" is rejected, a legacy line without kind still counts", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    writeFileSync(file, `${JSON.stringify({ kind: "spend", amount: "5000000" })}\n`);
    assert.equal(new SpendTracker({ SIC_SPEND_LEDGER: file }).degraded, true, "an explicit spend kind skips the reservation bookkeeping");
    writeFileSync(file, `${JSON.stringify({ amount: "5000000" })}\n`);
    const legacy = new SpendTracker({ SIC_SPEND_LEDGER: file });
    assert.equal(legacy.degraded, false, "a line with no kind is the legacy spend format");
    assert.equal(legacy.total, 5_000_000n);
  });
});
