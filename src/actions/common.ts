// Shared plumbing for SIC escrow actions: service lookup, parameter
// extraction (LLM tool-call params with a message-text fallback) and
// MCP result -> ActionResult mapping. Owns no client, no keys, no writes.
import type { ActionResult, HandlerOptions, IAgentRuntime, Memory } from "@elizaos/core";
import type { McpToolCaller, McpToolResult } from "../mcp.js";
import { SIC_MCP_SERVICE } from "../service.js";

/** Looks up the MCP service owned by SicMcpService; actions never spawn a client themselves. */
export function getCaller(runtime: IAgentRuntime): McpToolCaller {
  const service = runtime.getService(SIC_MCP_SERVICE) as McpToolCaller | null;
  if (!service) throw new Error(`SIC MCP service is not registered (${SIC_MCP_SERVICE}).`);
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

/** Positive integer task id from tool-call params, else from the message text ("task 7", "zadanie #7"). */
export function resolveTaskId(message: Memory, options?: HandlerOptions | Record<string, unknown>): string | null {
  const fromParams = paramString(options, "taskId");
  if (fromParams !== undefined && /^[1-9]\d*$/.test(fromParams)) return fromParams;
  const match = message.content.text?.match(/\b(?:task|zadanie)\s*#?\s*([1-9]\d*)\b/i);
  return match ? match[1] : null;
}

/** Maps an MCP tool result onto an ElizaOS action result. */
export function toActionResult(result: McpToolResult, label: string): ActionResult {
  if (result.isError) return { success: false, text: `${label} failed: ${result.text}` };
  return { success: true, text: result.text };
}

/** Calls one SIC MCP tool and never throws: transport errors become a failed action. */
export async function callSicTool(
  caller: McpToolCaller,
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
  if (amountUsdc && (!/^\d+(\.\d+)?$/.test(amountUsdc) || Number(amountUsdc) <= 0)) {
    return { problem: 'amountUsdc must be a positive decimal USDC string such as "1" or "0.5".' };
  }
  return { args: { amount, amountUsdc } };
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
  message: Memory,
  options: HandlerOptions | Record<string, unknown> | undefined,
  tool: string,
  label: string,
  extra: Record<string, unknown> = {},
): Promise<ActionResult> {
  const taskId = resolveTaskId(message, options);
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
