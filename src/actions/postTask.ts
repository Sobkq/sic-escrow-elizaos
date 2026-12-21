// SIC_POST_TASK: locks USDC in a new escrow task through the SIC MCP service.
// Thin wrapper: validate parameters here, let the MCP server enforce chain
// limits and its dry-run default (writes need SIC_MCP_ALLOW_WRITES + a key).
import type { Action, ActionResult, HandlerOptions } from "@elizaos/core";
import { amountParameter, amountUsdcParameter, callSicTool, compact, getCaller, paramString, resolveAmountArgs, workerAddressPattern } from "./common.js";

export const SIC_POST_TASK = "SIC_POST_TASK";

const POSITIVE_INT = /^[1-9]\d*$/;

type PostArgs = {
  spec: string;
  amount?: string;
  amountUsdc?: string;
  deadline?: string;
  inSeconds?: string;
  worker?: string;
};

/** Validates the tool-call parameters without touching MCP; returns a reason when invalid. */
export function resolvePostArgs(options: HandlerOptions | Record<string, unknown> | undefined): {
  args?: PostArgs;
  problem?: string;
} {
  const spec = paramString(options, "spec");
  const deadline = paramString(options, "deadline");
  const inSeconds = paramString(options, "inSeconds");
  const worker = paramString(options, "worker");
  const { args: amountArgs, problem: amountProblem } = resolveAmountArgs(options);

  if (!spec) return { problem: "spec is required: the task text to escrow." };
  if (!amountArgs) return { problem: amountProblem };
  if (deadline && inSeconds) return { problem: "Pass deadline or inSeconds, not both." };
  if (!deadline && !inSeconds) return { problem: "Pass deadline (unix seconds) or inSeconds." };
  if (deadline && !POSITIVE_INT.test(deadline)) return { problem: "deadline must be a unix timestamp in seconds." };
  if (inSeconds && !POSITIVE_INT.test(inSeconds)) return { problem: "inSeconds must be a positive integer." };
  if (worker && !workerAddressPattern.test(worker)) return { problem: "worker must be a 0x-prefixed 20-byte address." };

  return { args: { spec, ...amountArgs, deadline, inSeconds, worker } };
}

export const sicPostTaskAction: Action = {
  name: SIC_POST_TASK,
  similes: ["POST_SIC_TASK", "CREATE_ESCROW_TASK", "HIRE_WORKER_ESCROW"],
  description:
    "Post a new SIC escrow task: lock USDC for a spec with a deadline, optionally assigning a worker atomically. Needs amount or amountUsdc, deadline or inSeconds, and spec. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [
    { name: "spec", description: "Task text to escrow (stored as keccak256 on-chain).", required: true, schema: { type: "string" } },
    amountParameter,
    amountUsdcParameter,
    { name: "deadline", description: "Unix deadline in seconds.", schema: { type: "string" } },
    { name: "inSeconds", description: "Seconds from now until the deadline.", schema: { type: "string" } },
    { name: "worker", description: "Optional worker address (0x...); assigns atomically via postAndAssign.", schema: { type: "string" } },
  ],
  validate: async (_runtime, _message, _state, options) => resolvePostArgs(options).args !== undefined,
  handler: async (runtime, _message, _state, options): Promise<ActionResult> => {
    const { args, problem } = resolvePostArgs(options);
    if (!args) return { success: false, text: problem ?? "Invalid SIC post parameters." };
    try {
      const caller = getCaller(runtime);
      return await callSicTool(caller, "sic_post_task", compact(args), "SIC post");
    } catch (error) {
      return { success: false, text: error instanceof Error ? error.message : String(error) };
    }
  },
};
