import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { envValue, formatUsdc, totalSpendCapBaseUnits } from "./limits.js";
import { errorMessage } from "./redact.js";

const LEDGER_AMOUNT = /^(?:0|[1-9]\d*)$/;
const LEDGER_KINDS = new Set(["reserve", "settle", "unknown", "release"]);

type LedgerState = { settled: bigint; held: Map<string, bigint>; outcomes: Map<string, string> };

/**
 * A dead holder (pid gone) is detected at once. An unreadable lock is never
 * broken by age: a live holder may own it (EPERM/EACCES, IO error, a
 * half-written owner), so the waiter fails closed at the lock timeout instead.
 * Age only ever appears in the error message.
 */
export const DEFAULT_LOCK_TIMEOUT_MS = 35_000;
const LOCK_RETRY_MS = 10;
/** Largest delay a Node timer can represent (2^31 - 1 ms). */
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

/** SIC_LOCK_TIMEOUT_MS (default 35 s); unset, invalid, or oversized values keep the safe default. */
export function lockTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = envValue(env, "SIC_LOCK_TIMEOUT_MS");
  if (!raw) return DEFAULT_LOCK_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_NODE_TIMEOUT_MS ? parsed : DEFAULT_LOCK_TIMEOUT_MS;
}

/**
 * Who holds the ledger lock. The token is verified again on release, so a
 * process that lost the lock (taken over as stale) never deletes the new
 * holder's file. A legacy lock (one pid line) is read as pid + mtime.
 */
type LockOwner = { pid: number; token: string; ts: number };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Writes every byte or throws: a short write (disk full, interrupted syscall)
 * is completed in a loop instead of being fsynced as a torn line.
 */
function writeAllSync(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error(`the write made no progress (${offset}/${bytes.length} bytes)`);
    offset += written;
  }
}

/**
 * One in-flight spend. The amount is reserved (and durable) before the call
 * leaves, so a parallel call, a crash or a restart cannot forget it.
 */
export type SpendReservation = {
  readonly id: string;
  readonly amount: bigint;
  /** Confirmed success: the reservation becomes a real spend. */
  settle(): Promise<void>;
  /** Proven no-send (an explicit dry run): the reservation is released. */
  release(): Promise<void>;
  /** Timeout, transport error or crash: the amount stays counted (never under-count). */
  unknown(): Promise<void>;
};

/**
 * Cumulative sic_post_task spend for one process (and, through the ledger,
 * across processes). With SIC_SPEND_LEDGER set, every reservation and its
 * outcome are appended to a JSONL ledger (write + fsync) under a lock file, and
 * the total is re-read under that lock before each reservation, so parallel
 * calls and restarts cannot forget what was already spent or about to be.
 *
 * An unreadable ledger does not crash the service: it degrades to writes
 * disabled (fail closed - an unreadable total is never treated as zero) while
 * read-only tools keep working.
 */
export class SpendTracker {
  private settled = 0n;
  private readonly held = new Map<string, bigint>();
  /** Durable outcomes per reservation id: a retry after a lost ack is a no-op. */
  private readonly outcomes = new Map<string, string>();
  private readonly env: NodeJS.ProcessEnv;
  private isDegraded = false;
  private degradedReason = "";
  /** True once a ledger file was read or written: a later disappearance is not an empty ledger. */
  private ledgerSeen = false;
  /** Outcomes that reached memory but not the ledger: retried under the lock on the next spend. */
  private readonly pending = new Map<string, { amount: bigint; kind: "settle" | "release" | "unknown" }>();
  /** In-process mutex: reservations and settlements run one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    try {
      this.load(this.readLedger());
    } catch (error) {
      this.isDegraded = true;
      this.degradedReason = errorMessage(error);
    }
  }

  get total(): bigint {
    let total = this.settled;
    for (const amount of this.held.values()) total += amount;
    return total;
  }

  /** True when the ledger could not be read: writes are refused, reads keep working. */
  get degraded(): boolean {
    return this.isDegraded;
  }

  get ledgerPath(): string | undefined {
    return envValue(this.env, "SIC_SPEND_LEDGER");
  }

  private load(state: LedgerState): void {
    this.settled = state.settled;
    this.held.clear();
    for (const [id, amount] of state.held) this.held.set(id, amount);
    this.outcomes.clear();
    for (const [id, kind] of state.outcomes) this.outcomes.set(id, kind);
  }

  private readLedger(): LedgerState {
    const file = this.ledgerPath;
    if (!file) return { settled: 0n, held: new Map(), outcomes: new Map() };
    if (!existsSync(file)) {
      // A ledger that vanished while this process was using it is not an
      // empty ledger: the in-memory total would silently drop every
      // reservation and the cap would forget what may already be spent.
      // Only a fresh process (no ledger seen yet) starts from zero.
      if (this.ledgerSeen) {
        throw new Error(
          `Refusing to spend: the SIC_SPEND_LEDGER ${file} disappeared while in use. Total spend is unknown. ` +
            "If it was deleted on purpose, restart the process; otherwise restore the file.",
        );
      }
      return { settled: 0n, held: new Map(), outcomes: new Map() };
    }
    // Mark as seen before reading: a present-but-unreadable ledger must not
    // degrade into a "fresh start" if the file later disappears.
    this.ledgerSeen = true;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      throw new Error(`Refusing to spend: the SIC_SPEND_LEDGER ${file} cannot be read (${errorMessage(error)}). Total spend is unknown.`);
    }
    const settled = { value: 0n };
    const held = new Map<string, bigint>();
    const outcomes = new Map<string, string>();
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (line.trim() === "") continue;
      let entry: { kind?: unknown; amount?: unknown; id?: unknown };
      try {
        entry = JSON.parse(line) as { kind?: unknown; amount?: unknown; id?: unknown };
      } catch {
        throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} is not JSON. Total spend is unknown.`);
      }
      const { amount } = entry;
      if (typeof amount !== "string" || !LEDGER_AMOUNT.test(amount)) {
        throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} has no valid amount. Total spend is unknown.`);
      }
      const units = BigInt(amount);
      // A line with no kind is a legacy spend. An explicit kind must be a
      // reservation event: a hand-written "kind":"spend" skips the id and the
      // reservation bookkeeping, so it is an injection vector, not a format.
      if (entry.kind === undefined) {
        settled.value += units;
        continue;
      }
      const kind = entry.kind;
      if (typeof kind !== "string" || !LEDGER_KINDS.has(kind)) {
        throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} has an unknown kind. Total spend is unknown.`);
      }
      const { id } = entry;
      if (typeof id !== "string" || id === "") {
        throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} has no reservation id. Total spend is unknown.`);
      }
      if (kind === "reserve") {
        if (held.has(id)) {
          throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} reserves ${id} twice. Total spend is unknown.`);
        }
        held.set(id, units);
        continue;
      }
      if (held.get(id) !== units) {
        throw new Error(`Refusing to spend: SIC_SPEND_LEDGER ${file} line ${index + 1} (${kind}) does not match a reservation. Total spend is unknown.`);
      }
      held.delete(id);
      outcomes.set(id, kind);
      if (kind !== "release") settled.value += units;
    }
    return { settled: settled.value, held, outcomes };
  }

  /** Re-reads the ledger under the lock; a ledger that turned unreadable disables writes. */
  private refresh(): void {
    try {
      this.load(this.readLedger());
      // A successful re-read proves the ledger is intact again, so the flag is
      // cleared and the next reserve/settle/release can proceed: a repaired
      // ledger re-enables spending without a restart.
      this.isDegraded = false;
      this.degradedReason = "";
    } catch (error) {
      this.isDegraded = true;
      this.degradedReason = errorMessage(error);
      throw new Error(`Refusing to spend: the SIC_SPEND_LEDGER is unreadable (${this.degradedReason}); writes disabled until it is fixed.`);
    }
  }

  /**
   * Re-appends outcomes that reached memory but not the ledger (the append
   * failed after the call had already left). Runs under the lock after a
   * successful refresh, so a repaired ledger records them on the next spend
   * without an operator retrying by hand. The ledger is the truth: an outcome
   * that is already durable (or a reservation gone from the ledger) is dropped
   * instead of being re-appended blindly.
   */
  private flushPending(): void {
    for (const [id, entry] of [...this.pending]) {
      if (this.held.get(id) !== entry.amount) {
        this.pending.delete(id);
        continue;
      }
      try {
        this.append({ kind: entry.kind, id, amount: entry.amount });
      } catch {
        continue; // still broken: keep it for the next attempt
      }
      this.held.delete(id);
      if (entry.kind !== "release") this.settled += entry.amount;
      this.outcomes.set(id, entry.kind);
      this.pending.delete(id);
    }
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Serializes one critical section across processes sharing the ledger. */
  private async withLedgerLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const file = this.ledgerPath;
    if (!file) return fn();
    mkdirSync(path.dirname(file), { recursive: true });
    const release = await acquireFileLock(ledgerLockPath(file), lockTimeoutMs(this.env));
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private append(entry: { kind: string; id: string; amount: bigint }): void {
    const file = this.ledgerPath;
    if (!file) return;
    if (this.ledgerSeen && !existsSync(file)) {
      throw new Error(
        `Refusing to continue: the SIC_SPEND_LEDGER ${file} disappeared before append. Total spend would be under-counted.`,
      );
    }
    const line = `${JSON.stringify({ ts: new Date().toISOString(), tool: "sic_post_task", ...entry, amount: entry.amount.toString() })}\n`;
    const bytes = Buffer.from(line, "utf8");
    let fd: number | undefined;
    try {
      // Once seen, never recreate a disappeared ledger: open r+ so a missing file
      // fails closed instead of being silently re-created by append mode.
      fd = this.ledgerSeen ? openSync(file, "r+") : openSync(file, "a");
      // The file exists from here on: a later disappearance is not a fresh start.
      this.ledgerSeen = true;
      const size = fstatSync(fd).size;
      try {
        // Every byte is checked: a short write that is fsynced anyway would
        // leave a torn JSONL line and make the whole ledger unreadable.
        let offset = 0;
        while (offset < bytes.length) {
          const written = writeSync(fd, bytes, offset, bytes.length - offset, size + offset);
          if (written <= 0) throw new Error(`the ledger write made no progress (${offset}/${bytes.length} bytes)`);
          offset += written;
        }
        fsyncSync(fd);
      } catch (error) {
        // Roll the partial line back: a failed append must not corrupt the
        // ledger that the in-memory total still agrees with. Path-based
        // truncate: ftruncate on an O_APPEND fd is EPERM on Windows.
        try {
          truncateSync(file, size);
          fsyncSync(fd);
        } catch {
          // the truncate failed too: the next read fails closed on the torn line
        }
        throw error;
      }
    } catch (error) {
      throw new Error(
        `Refusing to continue: the SIC_SPEND_LEDGER ${file} could not be written (${errorMessage(error)}). Total spend would be under-counted.`,
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /**
   * Reserves `amount` before the call leaves: cap check and durable reservation
   * happen in one locked section, so parallel calls cannot all pass on the same old total.
   */
  async reserve(amount: bigint, env: NodeJS.ProcessEnv = this.env): Promise<SpendReservation> {
    if (amount <= 0n) throw new Error("Refusing to reserve a non-positive spend.");
    return this.exclusive(() =>
      this.withLedgerLock(() => {
        // Like settle/release, reserve re-reads under the lock: a repaired
        // ledger clears the degraded flag in the same process (refresh throws
        // while the ledger is still unreadable).
        if (this.ledgerPath) this.refresh();
        // A reservation whose outcome could not be recorded is retried here:
        // this is the production caller of the retry-after-repair path.
        this.flushPending();
        const cap = totalSpendCapBaseUnits(env);
        const current = this.total;
        if (current + amount > cap) {
          throw new Error(
            `Refusing to post a task of ${formatUsdc(amount)} USDC: total spend ${formatUsdc(current)} + ${formatUsdc(amount)} ` +
              `would exceed SIC_MCP_MAX_TOTAL_USDC ${formatUsdc(cap)} USDC.`,
          );
        }
        const id = randomUUID();
        this.append({ kind: "reserve", id, amount });
        this.held.set(id, amount);
        return this.reservation(id, amount);
      }),
    );
  }

  private reservation(id: string, amount: bigint): SpendReservation {
    let finalized = false;
    const finish = (kind: "settle" | "release" | "unknown"): Promise<void> =>
      this.exclusive(async () => {
        if (finalized) throw new Error(`Spend reservation ${id} is already finalized.`);
        await this.withLedgerLock(() => {
          if (this.ledgerPath) this.refresh();
          this.flushPending();
          if (this.held.get(id) !== amount) {
            // A retry after a durable outcome: the append can reach the disk and
            // still be reported as failed (fsync error, lost ack). The ledger is
            // the truth - the same outcome is a no-op, not an error.
            const durable = this.outcomes.get(id);
            if (durable === kind) return;
            if (durable !== undefined) throw new Error(`Spend reservation ${id} is already ${durable}.`);
            throw new Error(`Spend reservation ${id} is no longer in the ledger.`);
          }
          try {
            this.append({ kind, id, amount });
          } catch (error) {
            // The ledger write failed after the call left: keep the intended
            // outcome so the next locked operation records it once the ledger
            // is readable again (flushPending), instead of stranding it.
            this.pending.set(id, { amount, kind });
            throw error;
          }
          this.held.delete(id);
          if (kind !== "release") this.settled += amount;
          this.outcomes.set(id, kind);
        });
        // Only a durable outcome finalizes: a settle/release that failed before
        // its line became durable can be retried once the ledger is repaired,
        // instead of stranding the reservation (and silently dropping it on the
        // next restart). A retry after a half-visible line is a no-op above when
        // the outcome is already recorded - it never double-counts.
        finalized = true;
      });
    return { id, amount, settle: () => finish("settle"), release: () => finish("release"), unknown: () => finish("unknown") };
  }
}

/**
 * Reads the lock holder; undefined when the file is gone or not written yet.
 * Internal, exported for the lock tests (not part of the plugin API).
 */
export function readLockOwner(lockPath: string): LockOwner | undefined {
  let text: string;
  try {
    text = readFileSync(lockPath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as Partial<LockOwner>;
    if (typeof parsed.pid === "number" && typeof parsed.token === "string" && typeof parsed.ts === "number") {
      return { pid: parsed.pid, token: parsed.token, ts: parsed.ts };
    }
  } catch {
    // A legacy lock is just the holder's pid on one line.
  }
  const legacy = /^\s*(\d+)\s*$/.exec(text);
  if (legacy) {
    let mtime = Date.now();
    try {
      mtime = statSync(lockPath).mtimeMs;
    } catch {
      // released meanwhile: the mtime does not matter
    }
    return { pid: Number(legacy[1]), token: `legacy-${legacy[1]}`, ts: mtime };
  }
  return undefined;
}

/** True when a process with this pid exists (signal 0 probes without killing). */
function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Takes a stale lock away atomically: rename() succeeds for exactly one
 * contender, so two processes can never both break the same lock and enter the
 * critical section together (the old unlink-then-create race, review-0017).
 * The renamed file is verified against the owner that was judged stale; a lock
 * that was replaced meanwhile is put back instead of deleted.
 */
function breakStaleLock(lockPath: string, expected: LockOwner): boolean {
  const tombstone = `${lockPath}.${process.pid}.${randomUUID()}.stale`;
  try {
    renameSync(lockPath, tombstone);
  } catch {
    return false; // released or broken by another contender first
  }
  const moved = readLockOwner(tombstone);
  if (expected.token !== moved?.token) {
    // A fresh lock was renamed by mistake: put it back, but never over a lock
    // that appeared meanwhile (rename would replace it on POSIX and Windows).
    restoreMovedLock(tombstone, lockPath);
    return false;
  }
  try {
    unlinkSync(tombstone);
  } catch {
    // already gone
  }
  return true;
}

/**
 * Puts a lock that was renamed away back on its path, but only onto a free
 * path: link() creates the name atomically and fails with EEXIST when a fresh
 * lock is already there, so a live holder is never overwritten. The tombstone
 * is left behind on a conflict rather than deleting the moved lock.
 * Internal, exported for the lock tests (not part of the plugin API).
 */
export function restoreMovedLock(tombstone: string, lockPath: string): boolean {
  try {
    linkSync(tombstone, lockPath);
  } catch {
    return false;
  }
  try {
    unlinkSync(tombstone);
  } catch {
    // the restored link is what matters
  }
  return true;
}

/**
 * Removes the lock only while we still own it. The file is renamed to a
 * private name first and the owner is checked there, so the unlink can never
 * remove a lock that another process took over in between (TOCTOU).
 * Internal, exported for the lock tests (not part of the plugin API).
 */
export function releaseFileLock(lockPath: string, token: string): void {
  const owner = readLockOwner(lockPath);
  // Never move a lock that is visibly not ours: renaming first and restoring on
  // mismatch can strand a foreign lock when a fresh one appears in the window
  // (review 0026). An unreadable lock still goes through rename + verify below.
  if (owner !== undefined && owner.token !== token) return;
  const tombstone = `${lockPath}.${process.pid}.${randomUUID()}.release`;
  try {
    renameSync(lockPath, tombstone);
  } catch {
    return; // already released
  }
  if (readLockOwner(tombstone)?.token !== token) {
    restoreMovedLock(tombstone, lockPath);
    return;
  }
  try {
    unlinkSync(tombstone);
  } catch {
    // already gone
  }
}

/**
 * The lock file guarding a ledger. Windows file names are case-insensitive, so
 * two spellings of the same ledger path must map to one lock (otherwise two
 * processes lock different names for the same file): the directory is
 * canonicalized to its on-disk spelling and a new file's name is folded.
 * On POSIX systems the path is kept as written: their file systems are normally
 * case-sensitive, so two spellings are two files. A case-insensitive mount on a
 * non-Windows system (e.g. the default macOS volume) is not detected and would
 * still map two spellings to two locks - a known limitation, not folded here.
 * Internal, exported for the lock tests (not part of the plugin API).
 */
export function ledgerLockPath(ledgerPath: string): string {
  const resolved = path.resolve(ledgerPath);
  if (process.platform !== "win32") return `${resolved}.lock`;
  try {
    // The ledger exists: its real spelling already names one file.
    return `${realpathSync.native(resolved)}.lock`;
  } catch {
    // A new ledger: canonicalize the directory, fold the file name.
    const dir = path.dirname(resolved);
    let canonical: string;
    try {
      canonical = realpathSync.native(dir);
    } catch {
      canonical = dir.toLowerCase();
    }
    return path.join(canonical, `${path.basename(resolved).toLowerCase()}.lock`);
  }
}

async function acquireFileLock(lockPath: string, timeoutMs: number): Promise<() => void> {
  // Monotonic: a wall clock that steps back must not extend the wait forever.
  const started = performance.now();
  const owner: LockOwner = { pid: process.pid, token: randomUUID(), ts: Date.now() };
  let lastCreateError: unknown;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      const winContended = process.platform === "win32" && errno.code === "EPERM" && existsSync(lockPath);
      if (errno.code !== "EEXIST" && !winContended) {
        // A failed open never created this file: unlinking here could remove a
        // live holder's lock (EMFILE/EACCES/ENOSPC break mutual exclusion).
        throw new Error(`Refusing to spend: the spend ledger lock ${lockPath} could not be created (${errorMessage(error)}).`);
      }
      lastCreateError = error;
    }
    if (fd !== undefined) {
      try {
        writeAllSync(fd, `${JSON.stringify(owner)}\n`);
        fsyncSync(fd);
      } catch (error) {
        try {
          closeSync(fd);
        } catch {
          // the write failure is what matters
        }
        // We created this lock: a half-written owner is unreadable and would
        // block every process until an operator removed it, so it is removed
        // here - only here, where the file is provably ours.
        try {
          unlinkSync(lockPath);
        } catch {
          // already gone
        }
        throw new Error(`Refusing to spend: the spend ledger lock ${lockPath} could not be written (${errorMessage(error)}).`);
      }
      try {
        closeSync(fd);
      } catch {
        // the owner is durable and the lock is usable: a close error must not
        // mask the acquired lock
      }
      return () => releaseFileLock(lockPath, owner.token);
    }
    const holder = readLockOwner(lockPath);
    let lockExists = true;
    try {
      statSync(lockPath);
    } catch {
      lockExists = false; // released between the open attempt and the read
    }
    const elapsed = performance.now() - started;
    if (holder) {
      const holderAge = Math.max(0, Date.now() - holder.ts);
      const holderAlive = processAlive(holder.pid);
      if (!holderAlive && breakStaleLock(lockPath, holder)) continue;
      // A live holder is never broken by age: a suspended or slow process
      // keeps its lock and the waiter fails closed here.
      if (elapsed > timeoutMs) {
        if (holderAlive) {
          throw new Error(
            `Refusing to spend: timed out after ${timeoutMs} ms waiting for the spend ledger lock ${lockPath}. ` +
              `It was held by pid ${holder.pid} for ${Math.round(holderAge / 1000)} s. If the holder is stuck, stop it: ` +
              "the lock is taken over automatically as soon as the process is gone.",
          );
        }
        // The recorded holder is dead, but the lock could not be taken over
        // (a contender replaced it first, or the rename failed): the file on
        // disk may belong to someone else now, so never advise removing it.
        throw new Error(
          `Refusing to spend: timed out after ${timeoutMs} ms waiting for the spend ledger lock ${lockPath}. ` +
            `Its recorded holder pid ${holder.pid} is gone, so the stale lock is taken over automatically: retry.`,
        );
      }
    } else if (lockExists && elapsed > timeoutMs) {
      // Unreadable lock (EPERM/EACCES, IO error, a half-written owner): a live
      // holder may own it, so it is never broken by age - fail closed instead.
      throw new Error(
        `Refusing to spend: timed out after ${timeoutMs} ms waiting for the spend ledger lock ${lockPath}. ` +
          "The lock file exists but its owner cannot be read. A live holder may own it, so it is never removed automatically: " +
          "find the process holding it and stop it if it is stuck; only after proving no process holds it, remove the lock file.",
      );
    } else if (!lockExists && elapsed > timeoutMs) {
      throw new Error(`Refusing to spend: the spend ledger lock ${lockPath} could not be created (${errorMessage(lastCreateError)}).`);
    }
    await delay(LOCK_RETRY_MS);
  }
}
