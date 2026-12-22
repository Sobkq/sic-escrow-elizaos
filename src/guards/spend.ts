import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { formatUsdc, totalSpendCapBaseUnits } from "./limits.js";
import { errorMessage } from "./redact.js";

const LEDGER_AMOUNT = /^(?:0|[1-9]\d*)$/;
const LEDGER_KINDS = new Set(["reserve", "settle", "unknown", "release"]);

type LedgerState = { settled: bigint; held: Map<string, bigint> };

/** How long a spend waits for the cross-process ledger lock before refusing. */
const LOCK_TIMEOUT_MS = 10_000;
/** A lock older than this belonged to a crashed process and is broken. */
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 10;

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
  /** Confirmed failure (server said no, or a dry run): the reservation is released. */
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

async function acquireFileLock(lockPath: string): Promise<() => void> {
  const started = Date.now();
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // already released
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new Error(`Refusing to spend: the spend ledger lock ${lockPath} could not be created (${errorMessage(error)}).`);
      }
      let stale = false;
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        // released between the open and the stat
      }
      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch {
          // another process broke it first
        }
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error(`Refusing to spend: timed out after ${LOCK_TIMEOUT_MS} ms waiting for the spend ledger lock ${lockPath}.`);
      }
      await delay(LOCK_RETRY_MS);
    }
  }
}
