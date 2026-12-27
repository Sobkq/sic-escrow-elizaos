import type { McpToolCaller, McpToolResult } from "../mcp.js";
import { errorMessage, redactEnvValues } from "./redact.js";
import { rpcChainIdFromEnv, type ChainIdProbe } from "./rpc.js";
import type { SpendTracker } from "./spend.js";

export const USDC_DECIMALS = 6;
export const DEFAULT_MAX_TASK_USDC = "5";
export const DEFAULT_MAX_TOTAL_USDC = "10";
export const BASE_MAINNET_CHAIN_ID = 8453;

/** Every tool the published sic-escrow-mcp server exposes (upstream sdk/src/mcp.ts). */
export const SIC_TOOL_NAMES = [
  "sic_config",
  "sic_quote",
  "sic_read_task",
  "sic_preview_resolve",
  "sic_list_tasks",
  "sic_post_task",
  "sic_assign_worker",
  "sic_resolve",
  "sic_claim",
  "sic_submit",
  "sic_accept",
  "sic_dispute",
  "sic_refund",
  "sic_cancel",
  "sic_finalize",
] as const;

const KNOWN_TOOLS = new Set<string>(SIC_TOOL_NAMES);

/** Tools that can move USDC or change task state; the Base mainnet gate covers exactly these. */
export const SIC_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "sic_post_task",
  "sic_assign_worker",
  "sic_resolve",
  "sic_claim",
  "sic_submit",
  "sic_accept",
  "sic_dispute",
  "sic_refund",
  "sic_cancel",
  "sic_finalize",
]);

export type GuardOptions = {
  /** Environment the guards read (defaults to process.env); the service passes the merged MCP env. */
  env?: NodeJS.ProcessEnv;
  /** Chain id source for the mainnet gate (defaults to eth_chainId over SIC_RPC_URL). */
  chainId?: ChainIdProbe;
  /** Running total of real sic_post_task spend (defaults to no tracking when omitted). */
  spend?: SpendTracker;
};

/**
 * First non-empty (trimmed) env value for `key`: canonical name first, then
 * case-insensitive uppercase scan on Windows (env names are case-insensitive there).
 */
export function envValue(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = env[key]?.trim();
  if (direct) return direct;
  if (platform !== "win32") return undefined;
  const upper = key.toUpperCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper) {
      const trimmed = value?.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

export function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = envValue(env, name)?.toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** Decimal USDC string ("5", "0.5") to base units; null when malformed or too precise. */
export function parseUsdc(value: string): bigint | null {
  const text = value.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > USDC_DECIMALS) return null;
  return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(fraction.padEnd(USDC_DECIMALS, "0") || "0");
}

export function formatUsdc(units: bigint): string {
  const scale = 10n ** BigInt(USDC_DECIMALS);
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  return `${negative ? "-" : ""}${absolute / scale}.${(absolute % scale).toString().padStart(USDC_DECIMALS, "0")}`;
}

/** SIC_MCP_MAX_TASK_USDC (default 5 USDC) in base units; a malformed limit refuses every spend. */
export function spendCapBaseUnits(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = envValue(env, "SIC_MCP_MAX_TASK_USDC") ?? DEFAULT_MAX_TASK_USDC;
  const parsed = parseUsdc(raw);
  if (parsed === null) {
    throw new Error(`SIC_MCP_MAX_TASK_USDC must be a decimal USDC amount such as "5", got "${raw}". Refusing to spend.`);
  }
  return parsed;
}

/** SIC_MCP_MAX_TOTAL_USDC (default 10 USDC) in base units; a malformed limit refuses every spend. */
export function totalSpendCapBaseUnits(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = envValue(env, "SIC_MCP_MAX_TOTAL_USDC") ?? DEFAULT_MAX_TOTAL_USDC;
  const parsed = parseUsdc(raw);
  if (parsed === null) {
    throw new Error(`SIC_MCP_MAX_TOTAL_USDC must be a decimal USDC amount such as "10", got "${raw}". Refusing to spend.`);
  }
  return parsed;
}

export function assertKnownTool(name: string): void {
  if (!KNOWN_TOOLS.has(name)) {
    throw new Error(`Unknown SIC tool "${name}". This plugin only calls the ${SIC_TOOL_NAMES.length} sic-escrow-mcp tools it knows.`);
  }
}

/** Parsed amount fields of a sic_post_task call; throws on a present but malformed value. */
function requestedAmounts(args: Record<string, unknown>): bigint[] {
  // The server takes one amount: a call with both fields is refused before
  // anything is reserved, so a reservation can never be stranded on a pair
  // the server rejects (the amount would stay counted as unknown forever).
  if (args.amount !== undefined && args.amountUsdc !== undefined) {
    throw new Error(
      "Refusing to post a task: pass only one of amount (integer base units) or amountUsdc (decimal USDC), not both. " +
        "The server would reject the pair and the reservation would stay counted forever.",
    );
  }
  const requested: bigint[] = [];
  for (const field of ["amount", "amountUsdc"] as const) {
    const value = args[field];
    if (value === undefined) continue;
    const text = typeof value === "string" ? value.trim() : "";
    const parsed =
      text === "" ? null : field === "amount" ? (/^(?:0|[1-9]\d*)$/.test(text) ? BigInt(text) : null) : parseUsdc(text);
    if (parsed === null) {
      const hint =
        field === "amount" ? "Use integer base units (1 USDC = 1000000)." : 'Use a decimal USDC string such as "1" or "0.5".';
      // The value itself is never echoed: a mis-wired caller could pass a key here.
      const shown = typeof value === "string" ? `a ${value.length}-character string` : typeof value;
      throw new Error(`Refusing to post a task: ${field} is not a valid USDC amount (${shown}). ${hint}`);
    }
    requested.push(parsed);
  }
  return requested;
}

/**
 * Spend cap for fund-locking calls: sic_post_task is the only tool that takes an
 * amount (sic_assign_worker moves no USDC). Both amount forms are checked, so a
 * call that passes both still cannot exceed the cap in either unit. An amount that
 * is present but cannot be parsed is refused (fail closed): a cap that silently
 * passes what it cannot read is no cap at all.
 */
export function assertWithinSpendCap(name: string, args: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): void {
  if (name !== "sic_post_task") return;
  const requested = requestedAmounts(args);
  if (requested.length === 0) return; // no amount field: nothing can be spent, the server validates the rest
  const limit = spendCapBaseUnits(env);
  const over = requested.find((units) => units > limit);
  if (over !== undefined) {
    throw new Error(
      `Refusing to post a task of ${formatUsdc(over)} USDC (${over} base units): SIC_MCP_MAX_TASK_USDC is ${formatUsdc(limit)} USDC. ` +
        "Lower the amount or raise the limit only for a deployment you trust.",
    );
  }
}

/** True only for an explicit `dryRun: true` JSON result; unknown text counts as a real spend. */
function isDryRunResult(text: string): boolean {
  try {
    return (JSON.parse(text) as { dryRun?: unknown } | null)?.dryRun === true;
  } catch {
    return false;
  }
}

/**
 * What a reservation becomes after the call returned. A clean result with an
 * explicit dry run is the only proven no-send, so it is the only outcome that
 * gives the amount back. An isError is ambiguous even when its body carries a
 * dryRun field: the server also reports it after sending (receipt timeout,
 * missing event), and a failed call's text is not proof of no-send. So isError
 * wins over dryRun, and the amount stays counted as unknown - a retry can
 * never spend it twice.
 */
function reservationOutcome(result: McpToolResult): "release" | "unknown" | "settle" {
  if (result.isError) return "unknown";
  if (isDryRunResult(result.text)) return "release";
  return "settle";
}

/**
 * The task id a result reports, if any. For an unknown spend it is the
 * operator's key to check whether the transaction exists before reconciling
 * the ledger (an unknown reservation is never released automatically).
 */
function taskIdFromResult(text: string): string | undefined {
  try {
    const id = (JSON.parse(text) as { taskId?: unknown } | null)?.taskId;
    if (typeof id === "string" && id !== "") return id;
    if (typeof id === "number" && Number.isFinite(id)) return String(id);
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Mainnet gate for writes: chain 8453 is allowed only with SIC_MAINNET=true.
 * A chain id that cannot be read fails closed - never send a write blind.
 */
export async function assertWriteAllowed(
  env: NodeJS.ProcessEnv,
  chainId: ChainIdProbe,
): Promise<void> {
  let id: number;
  try {
    id = await chainId();
  } catch (error) {
    throw new Error(
      `Refusing to send a write: the chain id could not be read (${redactEnvValues(errorMessage(error), env)}). ` +
        "Set SIC_RPC_URL to the node the MCP server uses.",
    );
  }
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Refusing to send a write: invalid chain id ${String(id)}.`);
  }
  if (id === BASE_MAINNET_CHAIN_ID && !envFlag(env, "SIC_MAINNET")) {
    throw new Error(
      "Refusing to send a write on Base mainnet (chain 8453) without SIC_MAINNET=true. " +
        "Testnet is the default and this build is not audited.",
    );
  }
}

/**
 * The single door between the plugin and the MCP caller: allowlist, spend cap,
 * mainnet gate for writes, then redaction of both the result text and any error.
 */
export async function guardedCall(
  caller: McpToolCaller,
  name: string,
  args: Record<string, unknown> = {},
  options: GuardOptions = {},
): Promise<McpToolResult> {
  const env = options.env ?? process.env;
  assertKnownTool(name);
  assertWithinSpendCap(name, args, env);
  if (SIC_WRITE_TOOL_NAMES.has(name)) await assertWriteAllowed(env, options.chainId ?? rpcChainIdFromEnv(env));
  const amounts = name === "sic_post_task" ? requestedAmounts(args) : [];
  const spendAmount = amounts.length > 0 ? amounts.reduce((a, b) => (a > b ? a : b)) : null;
  // Reserve before the call leaves: the cap check and the reservation are one
  // locked step, so parallel posts cannot all pass on the same old total.
  const reservation = spendAmount !== null && options.spend ? await options.spend.reserve(spendAmount, env) : null;
  try {
    const result = await caller.callTool(name, args);
    let text = result.text;
    if (reservation) {
      const outcome = reservationOutcome(result);
      try {
        await reservation[outcome]();
      } catch (error) {
        // The call already left: a bookkeeping failure must not turn a real
        // on-chain outcome into an unlabelled failure (the agent would retry and
        // spend twice). The reservation stays counted in memory either way, and
        // the id and amount are what an operator needs to reconcile it.
        text +=
          `\n\nWARNING: the spend ledger could not record this ${outcome} for reservation ${reservation.id} ` +
          `(${formatUsdc(reservation.amount)} USDC): ${redactEnvValues(errorMessage(error), env)}. ` +
          "The amount stays counted against SIC_MCP_MAX_TOTAL_USDC until the ledger is fixed; it is retried on the next spend once the ledger is readable.";
      }
      if (outcome === "unknown") {
        // Unknown is never auto-released: hand the operator the reservation id
        // and the server's task id (when reported) to reconcile against the chain.
        const taskId = taskIdFromResult(result.text);
        text +=
          `\n\nNOTE: the spend of ${formatUsdc(reservation.amount)} USDC is unknown (reservation ${reservation.id}` +
          `${taskId === undefined ? "" : `, taskId ${taskId}`}). It stays counted against SIC_MCP_MAX_TOTAL_USDC ` +
          "until an operator confirms no transaction exists and reconciles the ledger.";
      }
    }
    return { ...result, text: redactEnvValues(text, env) };
  } catch (error) {
    // The call may have reached the server: keep the amount counted rather
    // than let a retry spend it twice.
    if (reservation) {
      try {
        await reservation.unknown();
      } catch (bookkeeping) {
        // Never swallow: a reservation without a durable outcome needs its id
        // and amount in front of the operator. The original error stays first.
        throw new Error(
          `${redactEnvValues(errorMessage(error), env)}\n\nWARNING: the spend of ${formatUsdc(reservation.amount)} USDC could not be recorded as unknown ` +
            `(reservation ${reservation.id}): ${redactEnvValues(errorMessage(bookkeeping), env)}. ` +
            "It stays counted against SIC_MCP_MAX_TOTAL_USDC; it is retried on the next spend once the ledger is readable.",
        );
      }
    }
    throw new Error(redactEnvValues(errorMessage(error), env));
  }
}
