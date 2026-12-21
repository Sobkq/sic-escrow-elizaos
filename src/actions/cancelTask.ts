// SIC_CANCEL_TASK: poster cancels an unclaimed task and gets the escrow back.
import type { Action, ActionResult } from "@elizaos/core";
import { resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_CANCEL_TASK = "SIC_CANCEL_TASK";

export const sicCancelTaskAction: Action = {
  name: SIC_CANCEL_TASK,
  similes: ["CANCEL_SIC_TASK", "ABORT_ESCROW_TASK", "WITHDRAW_OPEN_TASK"],
  description:
    "Cancel an unclaimed open SIC escrow task as the poster: the full escrow returns, no fee. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [taskIdParameter],
  validate: async (_runtime, message, _state, options) => resolveTaskId(message, options) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> =>
    runTaskIdTool(runtime, message, options, "sic_cancel", "SIC cancel"),
};
