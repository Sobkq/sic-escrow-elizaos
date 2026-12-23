import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { formatUsdc, totalSpendCapBaseUnits } from "./limits.js";
import { errorMessage } from "./redact.js";

const LEDGER_AMOUNT = /^(?:0|[1-9]\d*)$/;
const LEDGER_KINDS = new Set(["reserve", "settle", "unknown", "release"]);

type LedgerState = { settled: bigint; held: Map<string, bigint> };

/**
 * A dead holder (pid gone) is detected at once. A lock older than this is
 * broken only when its owner cannot be read: a live pid is never preempted by
 * age (a reused pid waits out LOCK_TIMEOUT_MS and fails closed).
 */
const LOCK_STALE_MS = 30_000;
/**
 * Wait deadline, kept above LOCK_STALE_MS: with a shorter timeout a waiter
 * would refuse before the stale lock it is waiting for could ever be broken
 * (review-0017: the 10 s timeout vs the 30 s staleness was a dead branch).
 */
const LOCK_TIMEOUT_MS = LOCK_STALE_MS + 5_000;
const LOCK_RETRY_MS = 10;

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
  private readonly env: NodeJS.ProcessEnv;
  private isDegraded = false;
  private degradedReason = "";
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
    return this.env.SIC_SPEND_LEDGER?.trim() || undefined;
  }

  private load(state: LedgerState): void {
    this.settled = state.settled;
    this.held.clear();
    for (const [id, amount] of state.held) this.held.set(id, amount);
  }

  private readLedger(): LedgerState {
    const file = this.ledgerPath;
    if (!file || !existsSync(file)) return { settled: 0n, held: new Map() };
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      throw new Error(`Refusing to spend: the SIC_SPEND_LEDGER ${file} cannot be read (${errorMessage(error)}). Total spend is unknown.`);
    }
    const settled = { value: 0n };
    const held = new Map<string, bigint>();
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
      const kind = entry.kind === undefined ? "spend" : entry.kind;
      if (kind === "spend") {
        settled.value += units;
        continue;
      }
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
      if (kind !== "release") settled.value += units;
    }
    return { settled: settled.value, held };
  }

  /** Re-reads the ledger under the lock; a ledger that turned unreadable disables writes. */
  private refresh(): void {
    try {
      this.load(this.readLedger());
    } catch (error) {
      this.isDegraded = true;
      this.degradedReason = errorMessage(error);
      throw new Error(`Refusing to spend: the SIC_SPEND_LEDGER is unreadable (${this.degradedReason}); writes disabled until it is fixed.`);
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
    const release = await acquireFileLock(`${file}.lock`);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private append(entry: { kind: string; id: string; amount: bigint }): void {
    const file = this.ledgerPath;
    if (!file) return;
    const line = `${JSON.stringify({ ts: new Date().toISOString(), tool: "sic_post_task", ...entry, amount: entry.amount.toString() })}\n`;
    try {
      const fd = openSync(file, "a");
      try {
        writeSync(fd, line);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      throw new Error(
        `Refusing to continue: the SIC_SPEND_LEDGER ${file} could not be written (${errorMessage(error)}). Total spend would be under-counted.`,
      );
    }
  }

  /**
   * Reserves `amount` before the call leaves: cap check and durable reservation
   * happen in one locked section, so parallel calls cannot all pass on the same old total.
   */
  async reserve(amount: bigint, env: NodeJS.ProcessEnv = this.env): Promise<SpendReservation> {
    if (amount <= 0n) throw new Error("Refusing to reserve a non-positive spend.");
    return this.exclusive(async () => {
      if (this.isDegraded) {
        throw new Error(`Refusing to spend: the SIC_SPEND_LEDGER is unreadable (${this.degradedReason}); writes disabled until it is fixed.`);
      }
      return this.withLedgerLock(() => {
        if (this.ledgerPath) this.refresh();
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
      });
    });
  }

  private reservation(id: string, amount: bigint): SpendReservation {
    let finalized = false;
    const finish = (kind: "settle" | "release" | "unknown"): Promise<void> =>
      this.exclusive(async () => {
        if (finalized) throw new Error(`Spend reservation ${id} is already finalized.`);
        finalized = true;
        await this.withLedgerLock(() => {
          if (this.ledgerPath) this.refresh();
          if (this.held.get(id) !== amount) throw new Error(`Spend reservation ${id} is no longer in the ledger.`);
          this.append({ kind, id, amount });
          this.held.delete(id);
          if (kind !== "release") this.settled += amount;
        });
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
function breakStaleLock(lockPath: string, expected: LockOwner | undefined): boolean {
  const tombstone = `${lockPath}.${process.pid}.${randomUUID()}.stale`;
  try {
    renameSync(lockPath, tombstone);
  } catch {
    return false; // released or broken by another contender first
  }
  const moved = readLockOwner(tombstone);
  if (expected?.token !== moved?.token) {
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

async function acquireFileLock(lockPath: string): Promise<() => void> {
  const started = Date.now();
  const owner: LockOwner = { pid: process.pid, token: randomUUID(), ts: Date.now() };
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, `${JSON.stringify(owner)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return () => releaseFileLock(lockPath, owner.token);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new Error(`Refusing to spend: the spend ledger lock ${lockPath} could not be created (${errorMessage(error)}).`);
      }
    }
    const holder = readLockOwner(lockPath);
    let holderAge: number;
    if (holder) {
      holderAge = Date.now() - holder.ts;
    } else {
      try {
        holderAge = Date.now() - statSync(lockPath).mtimeMs; // unreadable: fall back to the file age
      } catch {
        holderAge = Number.POSITIVE_INFINITY; // released between the open and the read
      }
    }
    const holderGone = holder !== undefined && !processAlive(holder.pid);
    // A live holder is never broken by age alone: a suspended or slow process
    // keeps its lock and the waiter fails closed at LOCK_TIMEOUT_MS. Age only
    // recovers a lock that cannot be read (no owner to probe).
    if (holderGone || (holder === undefined && holderAge > LOCK_STALE_MS)) {
      if (breakStaleLock(lockPath, holder)) continue;
    }
    if (Date.now() - started > LOCK_TIMEOUT_MS) {
      const held = holder ? ` It was held by pid ${holder.pid} for ${Math.round(holderAge / 1000)} s.` : "";
      throw new Error(
        `Refusing to spend: timed out after ${LOCK_TIMEOUT_MS} ms waiting for the spend ledger lock ${lockPath}.${held} ` +
          "If the holder is stuck, stop it or remove the lock file.",
      );
    }
    await delay(LOCK_RETRY_MS);
  }
}
