// Cross-process ledger lock: the lock file is the only thing that serializes
// two plugin processes sharing one SIC_SPEND_LEDGER. These probes use real
// child processes (tsx) on a temp ledger, so the in-process mutex cannot hide
// a missing lock: a live holder blocks a writer, and a crashed holder's lock is
// taken over so the total cap still holds.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SpendTracker, lockTimeoutMs } from "../src/guards/spend.js";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX_CLI = path.join(PLUGIN_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SPEND_URL = new URL("../src/guards/spend.ts", import.meta.url).href;
const USDC = 1_000_000n;

/** A real plugin process: waits for the barrier (when set), then reserves 5 USDC. */
const CHILD_SCRIPT = `import { existsSync, writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const barrier = process.env.LOCK_TEST_BARRIER;
if (barrier) while (!existsSync(barrier)) await sleep(5);
const { SpendTracker } = await import(process.env.LOCK_TEST_SPEND_URL);
if (process.env.LOCK_TEST_READY) writeFileSync(process.env.LOCK_TEST_READY, "");
try {
  await new SpendTracker({ SIC_SPEND_LEDGER: process.env.SIC_SPEND_LEDGER }).reserve(5000000n);
  writeFileSync(process.env.LOCK_TEST_RESULT, JSON.stringify({ ok: true }));
} catch (error) {
  writeFileSync(process.env.LOCK_TEST_RESULT, JSON.stringify({ ok: false, error: String((error && error.message) || error) }));
}
`;

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sic-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeChild(dir: string): string {
  const file = path.join(dir, "child.mjs");
  writeFileSync(file, CHILD_SCRIPT);
  return file;
}

function startChild(file: string, env: Record<string, string>): ChildProcess {
  return spawn(process.execPath, [TSX_CLI, file], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collect(child: ChildProcess): Promise<{ code: number | null; stderr: string }> {
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stderr })));
}

async function waitForFile(file: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!existsSync(file)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${file}`);
    await delay(10);
  }
}

describe("cross-process ledger lock (real child processes)", { concurrency: false }, () => {
  test("a live holder blocks another process until the lock is released", async (t) => {
    const dir = tempDir(t);
    const ledger = path.join(dir, "spend.jsonl");
    const lock = `${ledger}.lock`;
    const ready = path.join(dir, "ready");
    const result = path.join(dir, "result.json");
    // The parent is the live holder: a reservation in another process must wait.
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "test-holder", ts: Date.now() })}\n`);
    const child = startChild(writeChild(dir), {
      SIC_SPEND_LEDGER: ledger,
      LOCK_TEST_READY: ready,
      LOCK_TEST_RESULT: result,
      LOCK_TEST_SPEND_URL: SPEND_URL,
    });
    await waitForFile(ready);
    await delay(300);
    assert.equal(existsSync(result), false, "the child cannot reserve while a live process holds the lock");
    unlinkSync(lock);
    const childResult = await collect(child);
    assert.equal(childResult.code, 0, childResult.stderr);
    const outcome = JSON.parse(readFileSync(result, "utf8")) as { ok: boolean; error?: string };
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(existsSync(lock), false, "the lock is released after the reservation");
  });

  test("two processes on a crashed holder's lock never exceed the total cap", async (t) => {
    const dir = tempDir(t);
    const ledger = path.join(dir, "spend.jsonl");
    const lock = `${ledger}.lock`;
    // 5 of the 10 USDC cap is already held; exactly one 5 USDC reservation fits.
    writeFileSync(ledger, `${JSON.stringify({ kind: "reserve", id: "seed", amount: "5000000" })}\n`);
    // A holder that was killed: its pid is dead but the lock file (fresh mtime) stays.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, `${JSON.stringify({ pid: dead, token: "crashed", ts: Date.now() })}\n`);
    const childFile = writeChild(dir);
    const barrier = path.join(dir, "go");
    const results = [path.join(dir, "result-1.json"), path.join(dir, "result-2.json")];
    const children = results.map((result, index) =>
      startChild(childFile, {
        SIC_SPEND_LEDGER: ledger,
        LOCK_TEST_BARRIER: barrier,
        LOCK_TEST_READY: path.join(dir, `ready-${index}`),
        LOCK_TEST_RESULT: result,
        LOCK_TEST_SPEND_URL: SPEND_URL,
      }),
    );
    writeFileSync(barrier, "");
    // Attach to every child before awaiting any: both run concurrently and
    // finish together, and a "close" that already fired is never replayed.
    const collected = await Promise.all(children.map(collect));
    for (const childResult of collected) assert.equal(childResult.code, 0, childResult.stderr);
    const outcomes = results.map((file) => JSON.parse(readFileSync(file, "utf8")) as { ok: boolean; error?: string });
    assert.equal(outcomes.filter((outcome) => outcome.ok).length, 1, "exactly one reservation fits the remaining cap");
    const refused = outcomes.find((outcome) => !outcome.ok);
    assert.match(refused?.error ?? "", /would exceed SIC_MCP_MAX_TOTAL_USDC/, "the loser is refused by the cap, not by a lock timeout");
    assert.equal(new SpendTracker({ SIC_SPEND_LEDGER: ledger }).total, 10n * USDC, "total never exceeds the cap");
    assert.equal(existsSync(lock), false, "the crashed lock is taken over and released");
  });

  test("a crashed holder's lock is taken over at once, not after the lock timeout", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, `${JSON.stringify({ pid: dead, token: "crashed", ts: Date.now() })}\n`);
    const started = performance.now();
    await new SpendTracker(env).reserve(USDC);
    const elapsed = performance.now() - started;
    // A cold CI filesystem (Windows runner, antivirus) can take seconds for the
    // takeover; waiting for the holder to age out would take the 35 s lock
    // timeout instead, so this margin still proves the decision is the dead pid.
    const takeoverBudgetMs = 5_000;
    assert.ok(elapsed < takeoverBudgetMs, `the dead holder is detected by its pid, not by age (${Math.round(elapsed)} ms)`);
    assert.equal(existsSync(lock), false, "the taken-over lock is released");
  });

  test("an unreadable lock (EACCES) is not broken by age: a live holder may own it", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = path.join(fs.realpathSync.native(dir), `${path.basename(env.SIC_SPEND_LEDGER).toLowerCase()}.lock`);
    writeFileSync(lock, "half-written owner\n");
    // Older than any stale age: breaking by age would take it away at once.
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const realRead = fs.readFileSync;
    fs.readFileSync = ((file: unknown, ...rest: unknown[]) => {
      const same = process.platform === "win32"
        ? String(file).toLowerCase() === lock.toLowerCase()
        : String(file) === lock;
      if (same) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return (realRead as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    let outcome: "pending" | "reserved" | "refused" = "pending";
    const pending = new SpendTracker(env).reserve(USDC).then(
      () => {
        outcome = "reserved";
      },
      () => {
        outcome = "refused";
      },
    );
    try {
      await delay(300);
      assert.equal(outcome, "pending", `an unreadable lock is never broken while a holder may live (got ${outcome})`);
      assert.equal(existsSync(lock), true, "the unreadable lock is left in place");
    } finally {
      fs.readFileSync = realRead;
      syncBuiltinESMExports();
      if (existsSync(lock)) unlinkSync(lock);
    }
    await pending;
    assert.equal(outcome, "reserved", "the reservation finishes once the lock is gone");
  });

  test("clock skew: a wall clock jump does not expire the wait for a live lock", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "live", ts: Date.now() })}\n`);
    let outcome: "pending" | "reserved" | "refused" = "pending";
    const pending = new SpendTracker(env).reserve(USDC).then(
      () => {
        outcome = "reserved";
      },
      () => {
        outcome = "refused";
      },
    );
    await delay(50); // let the wait begin: the deadline start is already recorded
    const realNow = Date.now;
    Date.now = () => realNow() + 40_000; // the wall clock jumps forward mid-wait
    try {
      await delay(300);
      assert.equal(outcome, "pending", `a clock jump must not expire the wait (got ${outcome})`);
    } finally {
      Date.now = realNow;
      unlinkSync(lock);
    }
    await pending;
    assert.equal(outcome, "reserved");
  });

  test("clock skew: a backward wall clock jump does not extend the deadline", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "live", ts: Date.now() })}\n`);
    let outcome: "pending" | "reserved" | "refused" = "pending";
    const pending = new SpendTracker(env).reserve(USDC).then(
      () => {
        outcome = "reserved";
      },
      () => {
        outcome = "refused";
      },
    );
    await delay(50); // let the wait begin: the deadline start is recorded
    const realNow = Date.now;
    const realPerf = performance.now;
    Date.now = () => realNow() - 3_600_000; // the wall clock steps back an hour
    // Meanwhile the monotonic clock passes the deadline: a real 35 s wait is not a test.
    performance.now = () => realPerf() + 36_000;
    try {
      await Promise.race([pending, delay(300)]);
      // A wall-clock deadline would now be an hour away: the wait would hang.
      assert.equal(outcome, "refused", `a backward clock jump must not extend the deadline (got ${outcome})`);
    } finally {
      Date.now = realNow;
      performance.now = realPerf;
      if (existsSync(lock)) unlinkSync(lock);
    }
  });
});

// Fail-closed probes that do not need a child process: what the lock does with
// files it cannot read or open.
describe("lock fail-closed (unit probes)", { concurrency: false }, () => {
  test("a lock that cannot be opened is never unlinked: it may be a live holder's", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = path.join(fs.realpathSync.native(dir), `${path.basename(env.SIC_SPEND_LEDGER).toLowerCase()}.lock`);
    const foreign = `${JSON.stringify({ pid: process.pid, token: "foreign", ts: Date.now() })}\n`;
    writeFileSync(lock, foreign);
    const realOpen = fs.openSync;
    fs.openSync = ((file: unknown, ...rest: unknown[]) => {
      const same = process.platform === "win32"
        ? String(file).toLowerCase() === lock.toLowerCase()
        : String(file) === lock;
      if (same) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return (realOpen as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => new SpendTracker(env).reserve(USDC), /could not be created/);
    } finally {
      fs.openSync = realOpen;
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(lock), true, "a failed open never removes the existing lock");
    assert.equal(readFileSync(lock, "utf8"), foreign, "the live holder's lock is intact");
  });

  test("win32 EPERM on an existing lock is treated as contention (never unlinked), then succeeds once released", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    const foreign = `${JSON.stringify({ pid: process.pid, token: "live-holder", ts: Date.now() })}\n`;
    writeFileSync(lock, foreign);
    t.after(() => {
      if (existsSync(lock)) unlinkSync(lock);
    });
    const realOpen = fs.openSync;
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    fs.openSync = ((file: unknown, ...rest: unknown[]) => {
      const same = process.platform === "win32"
        ? String(file).toLowerCase() === lock.toLowerCase()
        : String(file) === lock;
      if (same && existsSync(lock)) {
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${lock}'`), { code: "EPERM" });
      }
      return (realOpen as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    let outcome: "pending" | "reserved" | "refused" = "pending";
    const pending = new SpendTracker(env).reserve(USDC).then(
      () => {
        outcome = "reserved";
      },
      () => {
        outcome = "refused";
      },
    );
    try {
      await delay(300);
      assert.equal(outcome, "pending", `EPERM on an existing lock must wait, not fail (got ${outcome})`);
      assert.equal(existsSync(lock), true, "the contended lock is never removed on EPERM");
      assert.equal(readFileSync(lock, "utf8"), foreign, "the live holder's lock is intact");
      unlinkSync(lock); // holder releases
      await pending;
      assert.equal(outcome, "reserved", "reservation succeeds once the holder releases the lock");
    } finally {
      fs.openSync = realOpen;
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
      syncBuiltinESMExports();
    }
  });

  test("win32 EPERM when the lock file does not exist fails fast (no spin)", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"), SIC_LOCK_TIMEOUT_MS: "50" };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    const realOpen = fs.openSync;
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    fs.openSync = ((file: unknown, ...rest: unknown[]) => {
      const same = process.platform === "win32"
        ? String(file).toLowerCase() === lock.toLowerCase()
        : String(file) === lock;
      if (same) {
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${lock}'`), { code: "EPERM" });
      }
      return (realOpen as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => new SpendTracker(env).reserve(USDC), /could not be created/);
      assert.equal(existsSync(lock), false, "no lock file was created or removed spuriously");
    } finally {
      fs.openSync = realOpen;
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
      syncBuiltinESMExports();
    }
  });

  test("EACCES on an existing lock still fails immediately (regression)", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"), SIC_LOCK_TIMEOUT_MS: "50" };
    const lock = path.join(fs.realpathSync.native(dir), `${path.basename(env.SIC_SPEND_LEDGER).toLowerCase()}.lock`);
    const foreign = `${JSON.stringify({ pid: process.pid, token: "foreign", ts: Date.now() })}\n`;
    writeFileSync(lock, foreign);
    const realOpen = fs.openSync;
    fs.openSync = ((file: unknown, ...rest: unknown[]) => {
      const same = process.platform === "win32"
        ? String(file).toLowerCase() === lock.toLowerCase()
        : String(file) === lock;
      if (same) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return (realOpen as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => new SpendTracker(env).reserve(USDC), /could not be created/);
    } finally {
      fs.openSync = realOpen;
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(lock), true, "the lock is left in place on EACCES");
    assert.equal(readFileSync(lock, "utf8"), foreign, "the holder's lock is intact");
  });
});

// The recovery advice is part of the contract: a message that says "remove the
// lock file" to a live holder can break mutual exclusion and blow the cap.
describe("lock timeout messages and SIC_LOCK_TIMEOUT_MS", { concurrency: false }, () => {
  test("SIC_LOCK_TIMEOUT_MS overrides the default; unset or invalid keeps 35 s", () => {
    assert.equal(lockTimeoutMs({}), 35_000);
    assert.equal(lockTimeoutMs({ SIC_LOCK_TIMEOUT_MS: "250" }), 250);
    for (const raw of ["0", "-5", "abc", " "]) assert.equal(lockTimeoutMs({ SIC_LOCK_TIMEOUT_MS: raw }), 35_000, raw);
  });

  test("a live holder's timeout message never advises removing the lock", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"), SIC_LOCK_TIMEOUT_MS: "50" };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    // A live but idle holder: removal would let a second process into the section.
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "live", ts: Date.now() })}\n`);
    t.after(() => {
      if (existsSync(lock)) unlinkSync(lock);
    });
    await assert.rejects(() => new SpendTracker(env).reserve(USDC), (error: Error) => {
      assert.match(error.message, /timed out after 50 ms/, "the configured timeout is reported");
      assert.match(error.message, new RegExp(`held by pid ${process.pid}`));
      assert.match(error.message, /taken over automatically/, "the safe recovery is takeover after the kill");
      assert.doesNotMatch(error.message, /remove the lock file/, "never advise removing a live holder's lock");
      return true;
    });
  });

  test("a recorded holder that is dead is not reported as 'held by pid'", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"), SIC_LOCK_TIMEOUT_MS: "50" };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, `${JSON.stringify({ pid: dead, token: "crashed", ts: Date.now() })}\n`);
    t.after(() => {
      if (existsSync(lock)) unlinkSync(lock);
    });
    // The takeover rename fails: the lock on disk may belong to someone else now.
    const realRename = fs.renameSync;
    fs.renameSync = ((from: unknown, to: unknown) => {
      if (String(to).endsWith(".stale")) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      return (realRename as (...args: unknown[]) => unknown)(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => new SpendTracker(env).reserve(USDC), (error: Error) => {
        assert.match(error.message, new RegExp(`pid ${dead} is gone`));
        assert.doesNotMatch(error.message, /held by pid/, "a known-dead pid is never presented as the holder");
        return true;
      });
    } finally {
      fs.renameSync = realRename;
      syncBuiltinESMExports();
    }
  });

  test("an unreadable lock's timeout message asks for proof before removing it", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl"), SIC_LOCK_TIMEOUT_MS: "50" };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    writeFileSync(lock, "half-written owner\n");
    t.after(() => {
      if (existsSync(lock)) unlinkSync(lock);
    });
    await assert.rejects(() => new SpendTracker(env).reserve(USDC), (error: Error) => {
      assert.match(error.message, /owner cannot be read/);
      assert.match(error.message, /only after proving no process holds it, remove the lock file/);
      return true;
    });
  });
});
