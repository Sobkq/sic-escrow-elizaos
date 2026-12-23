// Shared plumbing for SIC escrow actions: service lookup, parameter
// extraction (LLM tool-call params only - message text is never parsed) and
// MCP result -> ActionResult mapping. Owns no client, no keys, no writes.
import type { ActionResult, HandlerOptions, IAgentRuntime } from "@elizaos/core";
import { parseUsdc } from "../guards.js";
import type { McpToolResult } from "../mcp.js";
import { SIC_MCP_SERVICE, SicMcpService } from "../service.js";

/**
 * The only capability actions use from `SicMcpService`: one guarded MCP tool
 * call. Deliberately narrower than `McpToolCaller` (no `listTools`/`close`) -
 * the service owns the client, actions never do.
 */
export interface SicToolCaller {
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult>;
}

/** Looks up the MCP service owned by SicMcpService; actions never spawn a client themselves. */
export function getCaller(runtime: IAgentRuntime): SicToolCaller {
  const service: unknown = runtime.getService(SIC_MCP_SERVICE);
  if (service === null || service === undefined) {
    throw new Error(`SIC MCP service is not registered (${SIC_MCP_SERVICE}).`);
  }
  // A service registered under the same name but of another type would be a
  // silent guard bypass (allowlist, caps, mainnet gate, redaction live in
  // SicMcpService.callTool): only the real service is ever called.
  if (!(service instanceof SicMcpService)) {
    throw new Error(
      `SIC MCP service "${SIC_MCP_SERVICE}" is not a SicMcpService (got ${service.constructor?.name ?? typeof service}); refusing to call it without the guards.`,
    );
  }
  return service;
}

function parametersOf(options?: HandlerOptions | Record<string, unknown>): Record<string, unknown> {
  const parameters = (options as HandlerOptions | undefined)?.parameters;
  return (parameters ?? {}) as Record<string, unknown>;
}

/** A trimmed non-empty string parameter, or undefined when absent/blank. */
export function paramString(options: HandlerOptions | Record<string, unknown> | undefined, name: string): string | undefined {
  const value = parametersOf(options)[name];
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text === "" ? undefined : text;
}

/**
 * Positive integer task id from tool-call params only. Message text is never
 * parsed: "Do NOT accept task 5" must not turn into a sic_accept call.
 */
export function resolveTaskId(options?: HandlerOptions | Record<string, unknown>): string | null {
  const fromParams = paramString(options, "taskId");
  return fromParams !== undefined && /^[1-9]\d*$/.test(fromParams) ? fromParams : null;
}

/** Maps an MCP tool result onto an ElizaOS action result. */
export function toActionResult(result: McpToolResult, label: string): ActionResult {
  if (result.isError) return { success: false, text: `${label} failed: ${result.text}` };
  return { success: true, text: result.text };
}

/** Calls one SIC MCP tool and never throws: transport errors become a failed action. */
export async function callSicTool(
  caller: SicToolCaller,
  tool: string,
  args: Record<string, unknown>,
  label: string,
): Promise<ActionResult> {
  try {
    return toActionResult(await caller.callTool(tool, args), label);
  } catch (error) {
    return { success: false, text: error instanceof Error ? error.message : String(error) };
  }
}

/** Drops undefined entries so the MCP server sees only parameters the caller actually passed. */
export function compact(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}

/** amount/amountUsdc pair shared by quote and post: exactly one, well-formed. */
export function resolveAmountArgs(options: HandlerOptions | Record<string, unknown> | undefined): {
  args?: { amount?: string; amountUsdc?: string };
  problem?: string;
} {
  const amount = paramString(options, "amount");
  const amountUsdc = paramString(options, "amountUsdc");
  if (amount && amountUsdc) return { problem: "Pass amount or amountUsdc, not both." };
  if (!amount && !amountUsdc) return { problem: "Pass amount (base units) or amountUsdc (decimal USDC)." };
  if (amount && !/^[1-9]\d*$/.test(amount)) return { problem: "amount must be a positive integer in base units." };
  // Same parser as the spend guards: more than 6 decimals is rejected here too,
  // so an amount can never quote fine and then fail the cap as malformed.
  if (amountUsdc) {
    const units = parseUsdc(amountUsdc);
    if (units === null || units <= 0n) {
      return { problem: 'amountUsdc must be a positive decimal USDC string with at most 6 decimals, such as "1" or "0.5".' };
    }
  }
  return { args: { amount, amountUsdc } };
}

const BYTES32_HASH = /^0[xX][0-9a-fA-F]{64}$/;

/**
 * Free text passes through; anything that looks like a hash (starts with 0x)
 * must be a full 32-byte value. A truncated hash would silently be hashed as
 * text by the server, so it is refused instead.
 */
export function bytes32OrText(value: string): string | null {
  if (/^0[xX]/.test(value)) return BYTES32_HASH.test(value) ? value : null;
  return value;
}

/** Basis points (0-10000) from a number or numeric string; null when absent or invalid. */
export function parseBps(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const bps = Number(text);
  return bps <= 10_000 ? bps : null;
}

export const workerAddressPattern = /^0x[a-fA-F0-9]{40}$/;

/** Shared declaration for actions that address one task by id. */
export const taskIdParameter = {
  name: "taskId",
  description: "Positive integer id of the SIC task.",
  required: true,
  schema: { type: "string" },
} as const;

/** Shared amount parameters (pass exactly one). */
export const amountParameter = {
  name: "amount",
  description: "Task size in USDC base units (1 USDC = 1000000).",
  schema: { type: "string" },
} as const;

export const amountUsdcParameter = {
  name: "amountUsdc",
  description: 'Task size as decimal USDC, such as "1" or "0.5".',
  schema: { type: "string" },
} as const;

/**
 * Handler body shared by task-id actions: resolve the id, call one MCP tool,
 * map the result. The MCP server keeps its own dry-run/safe defaults; this
 * helper adds no authority of its own.
 */
export async function runTaskIdTool(
  runtime: IAgentRuntime,
  _message: unknown,
  options: HandlerOptions | Record<string, unknown> | undefined,
  tool: string,
  label: string,
  extra: Record<string, unknown> = {},
): Promise<ActionResult> {
  const taskId = resolveTaskId(options);
  if (!taskId) {
    return { success: false, text: "I need a task id (positive integer) for this SIC action." };
  }
  try {
    const caller = getCaller(runtime);
    return await callSicTool(caller, tool, { taskId, ...extra }, label);
  } catch (error) {
    return { success: false, text: error instanceof Error ? error.message : String(error) };
  }
}
