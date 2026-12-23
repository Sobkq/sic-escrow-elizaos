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
import { ledgerLockPath } from "../src/guards/spend.js";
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

  test("total cap boundary: exactly the cap passes, one base unit over is refused", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"), SIC_MCP_MAX_TOTAL_USDC: "5", SIC_MCP_MAX_TASK_USDC: "5" };
    const caller = mockCaller(REAL);
    const spend = new SpendTracker(env);
    await post(caller, spend, { amount: "5000000" }, env);
    assert.equal(spend.total, 5_000_000n, "the cap is inclusive");
    await assert.rejects(() => post(caller, spend, { amount: "1" }, env), /would exceed SIC_MCP_MAX_TOTAL_USDC 5\.000000/);
    assert.equal(caller.calls.length, 1, "one base unit over never reaches the server");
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

  test("reserve: a repaired ledger re-enables spending in the same process (no restart)", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    writeFileSync(file, "corrupted by a crash\n");
    const spend = new SpendTracker({ SIC_SPEND_LEDGER: file });
    assert.equal(spend.degraded, true);
    await assert.rejects(() => spend.reserve(1_000_000n), /writes disabled/);
    writeFileSync(file, ""); // the operator repairs the ledger
    const reservation = await spend.reserve(1_000_000n);
    assert.equal(spend.degraded, false, "a readable ledger clears the degraded flag without a restart");
    await reservation.release();
    const restarted = new SpendTracker({ SIC_SPEND_LEDGER: file });
    assert.equal(restarted.degraded, false);
    assert.equal(restarted.total, 0n);
  });

  test("lock path: two spellings of one ledger share one lock on Windows only", () => {
    const lower = path.join("ledger dir", "spend.jsonl");
    const upper = path.join("LEDGER DIR", "SPEND.JSONL");
    if (process.platform === "win32") {
      assert.equal(ledgerLockPath(lower), ledgerLockPath(upper), "Windows is case-insensitive: one lock");
    } else {
      assert.notEqual(ledgerLockPath(lower), ledgerLockPath(upper), "POSIX is case-sensitive: distinct files, distinct locks");
    }
    assert.equal(ledgerLockPath("spend.jsonl"), ledgerLockPath(path.resolve("spend.jsonl")), "relative and absolute spellings agree");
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

  /**
   * Patches fs.writeSync for the ledger file only - the ledger is recognized by
   * the path it was opened with, never by the shape of the line. The first
   * ledger write is cut in half; the second either completes it or fails with
   * ENOSPC. Returns the restore function.
   */
  function halfWriteLedger(ledger: string, secondWrite: "complete" | "throw"): () => void {
    const realOpen = fs.openSync;
    const realWrite = fs.writeSync;
    const wanted = path.resolve(ledger);
    let ledgerFd: number | undefined;
    let calls = 0;
    fs.openSync = ((file: fs.PathLike, flags: fs.OpenMode, ...rest: unknown[]) => {
      const fd = (realOpen as (...args: unknown[]) => number)(file, flags, ...rest);
      if (String(file) === wanted && flags === "a") ledgerFd = fd;
      return fd;
    }) as typeof fs.openSync;
    fs.writeSync = ((fd: number, data: string | Buffer, ...rest: unknown[]) => {
      if (ledgerFd !== undefined && fd === ledgerFd) {
        calls += 1;
        const offset = typeof rest[0] === "number" ? rest[0] : 0;
        const length = typeof rest[1] === "number" ? rest[1] : typeof data === "string" ? data.length : data.length - offset;
        if (calls === 1) {
          const half = Math.max(1, Math.floor(length / 2));
          return typeof data === "string" ? realWrite(fd, data.slice(offset, offset + half)) : realWrite(fd, data, offset, half);
        }
        if (calls === 2 && secondWrite === "throw") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return (realWrite as (...args: unknown[]) => number)(fd, data, ...rest);
    }) as typeof fs.writeSync;
    syncBuiltinESMExports();
    return () => {
      fs.openSync = realOpen;
      fs.writeSync = realWrite;
      syncBuiltinESMExports();
    };
  }

  test("ledger: a short write is completed, never a torn line", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const restore = halfWriteLedger(file, "complete");
    try {
      await new SpendTracker({ SIC_SPEND_LEDGER: file }).reserve(1_000_000n);
    } finally {
      restore();
    }
    const restarted = new SpendTracker({ SIC_SPEND_LEDGER: file });
    assert.equal(restarted.degraded, false, "the ledger is readable: the half line was completed");
    assert.equal(restarted.total, 1_000_000n);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
  });

  test("ledger: a failed write is rolled back, the ledger stays readable", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const restore = halfWriteLedger(file, "throw");
    try {
      await assert.rejects(() => new SpendTracker({ SIC_SPEND_LEDGER: file }).reserve(1_000_000n), /could not be written/);
    } finally {
      restore();
    }
    const restarted = new SpendTracker({ SIC_SPEND_LEDGER: file });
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

  test("settle: a retry after a durable-but-reported-failed outcome is a no-op, not an error", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const spend = new SpendTracker({ SIC_SPEND_LEDGER: file });
    const reservation = await spend.reserve(5_000_000n);
    const realFsync = fs.fsyncSync;
    const realTruncate = fs.truncateSync;
    let fsyncs = 0;
    // The settle line is written and fsynced, then the append is reported as
    // failed; the rollback fails too, so the outcome stays durable on disk.
    fs.fsyncSync = ((fd: number) => {
      fsyncs += 1;
      realFsync(fd);
      if (fsyncs === 2) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    }) as typeof fs.fsyncSync;
    fs.truncateSync = (() => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    }) as unknown as typeof fs.truncateSync;
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => reservation.settle(), /could not be written/);
    } finally {
      fs.fsyncSync = realFsync;
      fs.truncateSync = realTruncate;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2, "the settle line reached the ledger");
    await reservation.settle(); // the recorded outcome is accepted, not "no longer in the ledger"
    assert.equal(spend.total, 5_000_000n);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2, "the retry appended nothing");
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

  test("ledger: a ledger deleted between reserve and settle fails closed, not silently to zero", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const spend = new SpendTracker(env);
    const reservation = await spend.reserve(5_000_000n);
    rmSync(file); // an operator (or a cleanup job) deleted the ledger mid-process
    await assert.rejects(() => reservation.settle(), /disappeared while in use/);
    assert.equal(spend.degraded, true, "a vanished ledger disables writes instead of reading as zero");
    assert.equal(spend.total, 5_000_000n, "the reservation is still counted");
  });

  test("settle failure: the WARNING names the reservation and the amount", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const spend = new SpendTracker(env);
    let reservationId = "";
    const caller = mockCaller(() => {
      const first = JSON.parse(readFileSync(file, "utf8").trim().split("\n")[0] ?? "{}") as { id?: string };
      reservationId = first.id ?? "";
      writeFileSync(file, "corrupted by a crash\n");
      return { text: '{"taskId":"42"}', isError: false };
    });
    const result = await post(caller, spend, { amountUsdc: "1" }, env);
    assert.notEqual(reservationId, "", "the reservation id was read from the ledger");
    assert.match(result.text, new RegExp(`reservation ${reservationId}`), "the operator gets the id");
    assert.match(result.text, /1\.000000 USDC/, "and the amount");
    assert.match(result.text, /WARNING: the spend ledger could not record this settle/);
    assert.equal(spend.total, 1_000_000n, "the amount stays counted");
  });

  test("transport error: a failed unknown bookkeeping is reported, not swallowed", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const spend = new SpendTracker(env);
    let reservationId = "";
    const caller = mockCaller(() => {
      const first = JSON.parse(readFileSync(file, "utf8").trim().split("\n")[0] ?? "{}") as { id?: string };
      reservationId = first.id ?? "";
      writeFileSync(file, "corrupted by a crash\n");
      throw new Error("socket hang up");
    });
    await assert.rejects(
      () => post(caller, spend, { amountUsdc: "1" }, env),
      (error: Error) => {
        assert.match(error.message, /socket hang up/, "the original error stays first");
        assert.match(error.message, /could not be recorded as unknown/);
        assert.match(error.message, new RegExp(`reservation ${reservationId}`));
        assert.match(error.message, /1\.000000 USDC/);
        return true;
      },
    );
    assert.equal(spend.total, 1_000_000n);
  });

  test("settle: a failed outcome is retried by the next spend after the ledger is repaired", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: file };
    const spend = new SpendTracker(env);
    const reservation = await spend.reserve(5_000_000n);
    const intact = readFileSync(file, "utf8");
    writeFileSync(file, "corrupted by a crash\n");
    await assert.rejects(() => reservation.settle(), /unreadable/);
    writeFileSync(file, intact); // the operator repairs the ledger
    // No manual retry: the next spend is the production caller of the retry.
    await spend.reserve(1_000_000n);
    const restarted = new SpendTracker(env);
    assert.equal(restarted.degraded, false);
    assert.equal(restarted.total, 6_000_000n, "the pending settle was recorded by the next spend");
    await reservation.settle(); // already durable: a no-op, not a second line
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 3, "reserve + settle + reserve");
  });
});
