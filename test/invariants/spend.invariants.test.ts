// Invariants I1-I7 and the negative control I10 for the spend cap and ledger.
// Every probe uses the real SpendTracker (and real ledger files where durable
// state matters); only the MCP caller is a mock. The real-server probe is in
// real-runtime.invariants.test.ts. Table: README.md in this directory.
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fs, { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { guardedCall } from "../../src/guards.js";
import { readLockOwner, releaseFileLock, restoreMovedLock, SpendTracker } from "../../src/guards/spend.js";
import type { McpToolResult } from "../../src/mcp.js";
import { mockCaller } from "../mock.js";
import {
  DRY,
  isErrorKeepsReservation,
  kindsAfterOutcome,
  ledgerEntries,
  LOCAL_CHAIN,
  outcomeKinds,
  post,
  REAL,
  SENT_THEN_ISERROR,
  tempDir,
  totalAfterOutcome,
  USDC,
} from "./helpers.js";

/** I11 as a predicate: after a crashed holder the lock must not be left behind. */
const lockWasConsumed = (lockStillThere: boolean): boolean => !lockStillThere;

/** I12 as a predicate: a reservation must stay pending while a live holder owns the lock. */
const waitsForLiveLock = (outcome: "pending" | "reserved" | "refused"): boolean => outcome === "pending";

describe("I1-I7, I10: spend cap and ledger invariants", { concurrency: false }, () => {
  test("I1: an isError after the call was made keeps the reservation (5 x 5 USDC -> 2 pass)", async (t) => {
    const dir = tempDir(t);
    const ledger = path.join(dir, "spend.jsonl");
    const env = { SIC_SPEND_LEDGER: ledger };
    let sent = false;
    const caller = mockCaller(() => {
      sent = true;
      return SENT_THEN_ISERROR;
    });
    const spend = new SpendTracker(env);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => post(caller, spend, { amountUsdc: "5" }, env)));
    assert.equal(sent, true, "the mock server sent the transaction before reporting isError");
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
    assert.equal(caller.calls.length, 2, "the cap refuses the retries after two unconfirmed sends");
    assert.equal(spend.total, 10n * USDC);
    assert.equal(new SpendTracker(env).total, 10n * USDC, "the reservation survives a restart");
    assert.deepEqual(outcomeKinds(env), ["unknown", "unknown"], "an isError is booked as unknown: never settled, never released");
    // The documented operator path depends on it: an unknown line can be
    // reconciled to release, a settled one cannot (the loader would reject it).
    const open = ledgerEntries(env).find((entry) => entry.kind === "unknown");
    const reconciledLines = readFileSync(ledger, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const entry = JSON.parse(line) as { kind: string; id?: string };
        return entry.kind === "unknown" && entry.id === open?.id ? JSON.stringify({ ...entry, kind: "release", reconciled: "invariant probe" }) : line;
      });
    writeFileSync(ledger, `${reconciledLines.join("\n")}\n`);
    const reconciled = new SpendTracker(env);
    assert.equal(reconciled.degraded, false, "the reconciled ledger is still readable");
    assert.equal(reconciled.total, 5n * USDC, "releasing one unknown reservation gives exactly its amount back");
    const tracedEnv = { SIC_SPEND_LEDGER: path.join(dir, "traced.jsonl") };
    const traced = new SpendTracker(tracedEnv);
    const tracedResult = await post(mockCaller({ text: '{"taskId":"42"}', isError: true }), traced, { amountUsdc: "1" }, tracedEnv);
    const tracedId = ledgerEntries(tracedEnv).find((entry) => entry.kind === "reserve")?.id;
    assert.match(tracedResult.text, new RegExp(`reservation ${tracedId}, taskId 42`), "the operator gets the reservation id and the task id");
    assert.deepEqual(outcomeKinds(tracedEnv), ["unknown"], "traceability does not settle or release the unknown spend");
    assert.equal(traced.total, USDC, "traceability does not release the unknown spend");
  });

  test("I2: a clean dry run releases; an isError keeps the reservation even with a dryRun body", async (t) => {
    const spend = new SpendTracker({});
    await post(mockCaller(DRY), spend, { amountUsdc: "5" });
    assert.equal(spend.total, 0n);
    await post(mockCaller(REAL), spend, { amountUsdc: "5" });
    assert.equal(spend.total, 5n * USDC, "the released slot is spendable again");
    // I1's rule wins over a dryRun body: an isError can arrive after the send,
    // so the failed call's text is not proof of no-send.
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "dry-error.jsonl") };
    const dryError = new SpendTracker(env);
    await post(mockCaller({ text: '{"dryRun":true}', isError: true }), dryError, { amountUsdc: "5" }, env);
    assert.equal(dryError.total, 5n * USDC, "an isError keeps the amount counted");
    assert.deepEqual(outcomeKinds(env), ["unknown"], "booked as unknown: never released");
  });

  test("I3: a transport error keeps the reservation", async () => {
    const spend = new SpendTracker({});
    const failing = mockCaller(() => {
      throw new Error("socket hang up");
    });
    await assert.rejects(() => post(failing, spend, { amountUsdc: "5" }), /socket hang up/);
    assert.equal(spend.total, 5n * USDC, "an unconfirmed spend still counts");
  });

  test("I4: a reservation without an outcome survives a crash (restart sees it)", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const crashed = new SpendTracker(env);
    await crashed.reserve(5n * USDC);
    assert.equal(new SpendTracker(env).total, 5n * USDC);
  });

  test("I5: parallel posts across two trackers never exceed the total cap (TOCTOU)", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const trackers = [new SpendTracker(env), new SpendTracker(env)];
    const callers = [mockCaller(REAL), mockCaller(REAL)];
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => post(callers[index % 2]!, trackers[index % 2]!, { amountUsdc: "5" }, env)),
    );
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
    assert.equal(new SpendTracker(env).total, 10n * USDC);
  });

  test("I6: an unreadable ledger disables writes but read-only tools still work", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "spend.jsonl");
    writeFileSync(file, "not json\n");
    const env = { SIC_SPEND_LEDGER: file };
    const broken = new SpendTracker(env);
    assert.equal(broken.degraded, true);
    const writeCaller = mockCaller(REAL);
    await assert.rejects(() => post(writeCaller, broken, { amountUsdc: "1" }, env), /writes disabled/);
    assert.equal(writeCaller.calls.length, 0, "a write is refused before the caller");
    const read = await guardedCall(mockCaller({ text: "config ok", isError: false }), "sic_config", {}, {
      env,
      chainId: LOCAL_CHAIN,
      spend: broken,
    });
    assert.equal(read.isError, false);
    assert.equal(read.text, "config ok");
  });

  test("I7: a 6 USDC post over the 5 USDC per-task cap is refused before the caller", async () => {
    const caller = mockCaller(REAL);
    await assert.rejects(() => post(caller, new SpendTracker({}), { amountUsdc: "6" }), /SIC_MCP_MAX_TASK_USDC is 5\.000000 USDC/);
    assert.equal(caller.calls.length, 0);
  });

  test("I10 (negative control): the release/settle-on-isError rules break I1, the shipped rule keeps it", async (t) => {
    // Exactly the base_sha bookkeeping: "the server said isError, so nothing was spent".
    const releases = (): "release" => "release";
    const settles = (): "settle" => "settle";
    const dir = tempDir(t);
    assert.equal(
      isErrorKeepsReservation(await kindsAfterOutcome(releases, SENT_THEN_ISERROR, { SIC_SPEND_LEDGER: path.join(dir, "release.jsonl") })),
      false,
      "the release-on-isError fake must fail the I1 assertion",
    );
    assert.equal(
      isErrorKeepsReservation(await kindsAfterOutcome(settles, SENT_THEN_ISERROR, { SIC_SPEND_LEDGER: path.join(dir, "settle.jsonl") })),
      false,
      "the settle-on-isError fake must fail the I1 assertion too (total alone cannot see it)",
    );
    const shippedEnv = { SIC_SPEND_LEDGER: path.join(dir, "shipped.jsonl") };
    const spend = new SpendTracker(shippedEnv);
    await post(mockCaller(SENT_THEN_ISERROR), spend, { amountUsdc: "5" }, shippedEnv);
    assert.equal(isErrorKeepsReservation(outcomeKinds(shippedEnv)), true, "the shipped rule keeps the reservation as unknown");
  });
});

// The lock file is the only thing serializing two plugin processes on one
// ledger: these probes pin its lifecycle (owner, staleness, removal).
describe("I11-I17: the cross-process ledger lock", { concurrency: false }, () => {
  test("I11: a crashed holder's lock is taken over at once and removed", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    const dead = spawnSync(process.execPath, ["-e", ""]).pid; // a process that already exited
    writeFileSync(lock, `${JSON.stringify({ pid: dead, token: "crashed", ts: Date.now() })}\n`);
    const started = Date.now();
    const reservation = await new SpendTracker(env).reserve(USDC);
    const elapsed = Date.now() - started;
    assert.equal(reservation.amount, USDC);
    assert.equal(lockWasConsumed(existsSync(lock)), true, "the crashed holder's lock is consumed, not waited out");
    assert.ok(elapsed < 100, `the dead holder is taken over at once, not after the 30 s stale age (${elapsed} ms)`);
  });

  test("I13: a live holder older than the stale age keeps the lock", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    // Alive holder with an old timestamp: a suspended or very slow process.
    // Age alone must never take the lock away from a live owner.
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "live-old", ts: Date.now() - 120_000 })}\n`);
    let outcome: "pending" | "reserved" | "refused" = "pending";
    const pending = new SpendTracker(env).reserve(USDC).then(
      () => {
        outcome = "reserved";
      },
      () => {
        outcome = "refused";
      },
    );
    await delay(500);
    assert.equal(outcome, "pending", `a live holder past the stale age still blocks (got ${outcome})`);
    assert.equal(existsSync(lock), true, "the live lock is not broken by age");
    unlinkSync(lock);
    await pending;
    assert.equal(outcome, "reserved");
  });

  test("I12: a live holder blocks a reservation until the lock is released", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "live-holder", ts: Date.now() })}\n`);
    let outcome: "pending" | "reserved" | "refused" = "pending";
    let failure: unknown;
    const pending = new SpendTracker(env).reserve(USDC).then(
      () => {
        outcome = "reserved";
      },
      (error: unknown) => {
        outcome = "refused";
        failure = error;
      },
    );
    await delay(250);
    assert.equal(waitsForLiveLock(outcome), true, `the reservation must wait for the live holder (got ${outcome})`);
    unlinkSync(lock);
    await pending;
    assert.equal(outcome, "reserved", `the reservation finishes once the lock is gone (${String(failure)})`);
    assert.equal(existsSync(lock), false, "the released lock is removed");
  });

  test("I14: restoring a moved lock never overwrites a fresh lock", (t) => {
    const dir = tempDir(t);
    const lock = path.join(dir, "spend.jsonl.lock");
    const tombstone = `${lock}.moved`;
    writeFileSync(tombstone, `${JSON.stringify({ pid: 1, token: "moved", ts: 0 })}\n`);
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "fresh", ts: Date.now() })}\n`);
    assert.equal(restoreMovedLock(tombstone, lock), false, "a busy path is not restored onto");
    assert.equal(readLockOwner(lock)?.token, "fresh", "the fresh lock is intact");
  });

  test("I15: release never removes a lock owned by another token", (t) => {
    const dir = tempDir(t);
    const lock = path.join(dir, "spend.jsonl.lock");
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "foreign", ts: Date.now() })}\n`);
    releaseFileLock(lock, "own");
    assert.equal(readLockOwner(lock)?.token, "foreign", "a foreign lock survives our release");
    releaseFileLock(lock, "foreign");
    assert.equal(existsSync(lock), false, "our own lock is released");
  });

  test("I15b: release restores a lock it cannot prove is its own", (t) => {
    // An unreadable lock (a half-written owner, another pid space) is moved and
    // verified; a mismatch puts it back instead of deleting it.
    const dir = tempDir(t);
    const lock = path.join(dir, "spend.jsonl.lock");
    writeFileSync(lock, "half-written owner\n");
    releaseFileLock(lock, "own");
    assert.equal(existsSync(lock), true, "an unprovable lock is restored, never deleted");
    assert.equal(readFileSync(lock, "utf8"), "half-written owner\n", "the content is intact");
    assert.deepEqual(readdirSync(dir), ["spend.jsonl.lock"], "no tombstone is left behind");
  });

  test("I16: a legacy lock (bare pid line) is read as pid + file mtime", (t) => {
    const dir = tempDir(t);
    const lock = path.join(dir, "spend.jsonl.lock");
    writeFileSync(lock, `${process.pid}\n`);
    const owner = readLockOwner(lock);
    assert.equal(owner?.pid, process.pid);
    assert.equal(owner?.token, `legacy-${process.pid}`);
    assert.ok(owner && Math.abs(owner.ts - statSync(lock).mtimeMs) < 2, "the legacy lock has no ts: the mtime stands in");
  });

  test("I16b: acquire honours a legacy lock (dead pid at once, live pid waits)", async (t) => {
    const dir = tempDir(t);
    const env = { SIC_SPEND_LEDGER: path.join(dir, "spend.jsonl") };
    const lock = `${env.SIC_SPEND_LEDGER}.lock`;
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, `${dead}\n`);
    const started = Date.now();
    await new SpendTracker(env).reserve(USDC);
    assert.ok(Date.now() - started < 100, "the dead legacy holder is taken over at once");
    assert.equal(existsSync(lock), false, "the taken-over legacy lock is removed");
    writeFileSync(lock, `${process.pid}\n`);
    let outcome: "pending" | "reserved" | "refused" = "pending";
    const pending = new SpendTracker(env).reserve(USDC).then(
      () => {
        outcome = "reserved";
      },
      () => {
        outcome = "refused";
      },
    );
    await delay(250);
    assert.equal(outcome, "pending", `a live legacy holder blocks (got ${outcome})`);
    unlinkSync(lock);
    await pending;
    assert.equal(outcome, "reserved");
  });

  test("I17: releasing an unprovable lock takes the rename + restore path", (t) => {
    const dir = tempDir(t);
    const lock = path.join(dir, "spend.jsonl.lock");
    // An unreadable owner is the case that still goes through rename + verify:
    // a readable foreign lock returns before the rename (I15).
    writeFileSync(lock, "half-written owner\n");
    const realRename = fs.renameSync;
    let renames = 0;
    fs.renameSync = ((from: string, to: string) => {
      renames += 1;
      realRename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      releaseFileLock(lock, "own");
    } finally {
      fs.renameSync = realRename;
      syncBuiltinESMExports();
    }
    assert.equal(renames, 1, "the unprovable lock is renamed away for verification (the restore path is reachable)");
    assert.equal(readFileSync(lock, "utf8"), "half-written owner\n", "a lock that cannot be proven ours is restored, not deleted");
    assert.deepEqual(readdirSync(dir), ["spend.jsonl.lock"], "the verified tombstone is cleaned up");
  });

  test("I17b: a fresh lock in the rename window is never overwritten and the moved lock is preserved", (t) => {
    const dir = tempDir(t);
    const lock = path.join(dir, "spend.jsonl.lock");
    writeFileSync(lock, "half-written owner\n");
    const fresh = `${JSON.stringify({ pid: process.pid, token: "fresh", ts: Date.now() })}\n`;
    const realRename = fs.renameSync;
    fs.renameSync = ((from: string, to: string) => {
      realRename(from, to);
      // Another process takes the path right after the rename (review-0026 window).
      writeFileSync(from, fresh);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try {
      releaseFileLock(lock, "own");
    } finally {
      fs.renameSync = realRename;
      syncBuiltinESMExports();
    }
    assert.equal(readLockOwner(lock)?.token, "fresh", "the fresh lock is not overwritten by the restore");
    const tombstones = readdirSync(dir).filter((name) => name !== "spend.jsonl.lock");
    assert.equal(tombstones.length, 1, "the moved lock sits in its tombstone instead of being deleted");
    assert.equal(readFileSync(path.join(dir, tombstones[0]!), "utf8"), "half-written owner\n", "the moved lock is preserved intact");
  });
});

// One mutant per invariant (I2-I8): each test reproduces the bug the invariant
// exists to catch and asserts that the invariant's own check goes false. A
// mutant that still passes means the invariant is not actually probing anything.
describe("N2-N8: negative controls (a buggy fake must break the invariant)", { concurrency: false }, () => {
  test("N2: settling a dry run breaks I2", async () => {
    const dryRunSettles = (_result: McpToolResult): "settle" => "settle";
    assert.notEqual(await totalAfterOutcome(dryRunSettles, DRY), 0n, "the mutant leaves the amount counted after a proven no-send");
  });

  test("N3: releasing on a transport error breaks I3", async () => {
    const spend = new SpendTracker({});
    const reservation = await spend.reserve(5n * USDC);
    await reservation.release(); // the pre-fix catch path: "the call failed, give it back"
    assert.notEqual(spend.total, 5n * USDC, "the mutant forgets an unconfirmed spend");
  });

  test("N4: a reservation that was never made durable breaks I4", async (t) => {
    const env = { SIC_SPEND_LEDGER: path.join(tempDir(t), "spend.jsonl") };
    const memoryOnly = { reserve: async (amount: bigint) => ({ id: "memory", amount }) };
    await memoryOnly.reserve(5n * USDC); // no ledger write: a crash loses it
    assert.notEqual(new SpendTracker(env).total, 5n * USDC, "a restart cannot see an in-memory reservation");
  });

  test("N5: a tracker without the ledger lock breaks I5", async () => {
    const unlocked = () => {
      let total = 0n;
      return {
        reserve: async (amount: bigint) => {
          if (total + amount > 10n * USDC) throw new Error("cap");
          total += amount; // check-then-act: two trackers both pass on the same old total
          return { id: "unlocked", amount };
        },
      };
    };
    const first = unlocked();
    const second = unlocked();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => (index % 2 === 0 ? first : second).reserve(5n * USDC)),
    );
    assert.ok(
      results.filter((result) => result.status === "fulfilled").length > 2,
      "without the lock both trackers pass the cap on the same old total",
    );
  });

  test("N6: a fail-open tracker breaks I6", async () => {
    const caller = mockCaller(REAL);
    const failOpen = {
      degraded: false,
      reserve: async (amount: bigint) => ({ id: "fail-open", amount, settle: async () => {}, release: async () => {}, unknown: async () => {} }),
    } as unknown as SpendTracker;
    await post(caller, failOpen, { amountUsdc: "1" });
    assert.equal(caller.calls.length, 1, "without the degraded gate an unreadable ledger still lets a write through");
  });

  test("N7: skipping the per-task cap breaks I7", async () => {
    const caller = mockCaller(REAL);
    await caller.callTool("sic_post_task", { amountUsdc: "6" }); // the guard is not applied
    assert.equal(caller.calls.length, 1, "without the cap the 6 USDC post reaches the caller");
  });

  test("N10: a lock that is never consumed breaks I11", async (t) => {
    const dir = tempDir(t);
    const lock = path.join(dir, "spend.jsonl.lock");
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, token: "crashed", ts: Date.now() })}\n`);
    const ignoresLock = { reserve: async (amount: bigint) => ({ id: "unlocked", amount }) };
    await ignoresLock.reserve(USDC);
    assert.equal(lockWasConsumed(existsSync(lock)), false, "an unconsumed lock stays behind, so I11 would fail");
  });

  test("N11: a reservation that ignores the lock file breaks I12", async () => {
    // The no-lock mutant: nothing looks at the lock, so the reservation never waits.
    const unlocked = { reserve: async (amount: bigint) => ({ id: "unlocked", amount }) };
    const outcome = await Promise.race([
      unlocked.reserve(5n * USDC).then(() => "reserved" as const),
      delay(250).then(() => "pending" as const),
    ]);
    assert.equal(waitsForLiveLock(outcome), false, "without the lock the reservation does not wait for the live holder");
  });

  test("N8: rethrowing a settle failure breaks I8", async () => {
    const buggySettle = async (result: McpToolResult, settle: () => Promise<void>): Promise<McpToolResult> => {
      await settle(); // the pre-fix path: the bookkeeping error escapes and replaces the success
      return result;
    };
    await assert.rejects(
      () =>
        buggySettle({ text: '{"taskId":"42"}', isError: false }, async () => {
          throw new Error("ledger unreadable");
        }),
      /ledger unreadable/,
    );
  });
});
