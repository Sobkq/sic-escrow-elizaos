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

export function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name]?.trim().toLowerCase();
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
  return `${units / scale}.${(units % scale).toString().padStart(USDC_DECIMALS, "0")}`;
}

/** SIC_MCP_MAX_TASK_USDC (default 5 USDC) in base units; a malformed limit refuses every spend. */
export function spendCapBaseUnits(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env.SIC_MCP_MAX_TASK_USDC?.trim() || DEFAULT_MAX_TASK_USDC;
  const parsed = parseUsdc(raw);
  if (parsed === null) {
    throw new Error(`SIC_MCP_MAX_TASK_USDC must be a decimal USDC amount such as "5", got "${raw}". Refusing to spend.`);
  }
  return parsed;
}

/** SIC_MCP_MAX_TOTAL_USDC (default 10 USDC) in base units; a malformed limit refuses every spend. */
export function totalSpendCapBaseUnits(env: NodeJS.ProcessEnv = process.env): bigint {
  const raw = env.SIC_MCP_MAX_TOTAL_USDC?.trim() || DEFAULT_MAX_TOTAL_USDC;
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
    if (reservation) {
      if (result.isError || isDryRunResult(result.text)) await reservation.release();
      else await reservation.settle();
    }
    return { ...result, text: redactEnvValues(result.text, env) };
  } catch (error) {
    // The call may have reached the server: keep the amount counted rather
    // than let a retry spend it twice. A failed bookkeeping step must not
    // replace the original error, and the reservation stays counted.
    if (reservation) await reservation.unknown().catch(() => {});
    throw new Error(redactEnvValues(errorMessage(error), env));
  }
}
