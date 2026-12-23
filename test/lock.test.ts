// Cross-process ledger lock: the lock file is the only thing that serializes
// two plugin processes sharing one SIC_SPEND_LEDGER. These probes use real
// child processes (tsx) on a temp ledger, so the in-process mutex cannot hide
// a missing lock: a live holder blocks a writer, and a crashed holder's lock is
// taken over so the total cap still holds.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SpendTracker } from "../src/guards/spend.js";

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
});
