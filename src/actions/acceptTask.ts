// SIC_ACCEPT_TASK: poster accepts a submission and settles the SIC escrow task.
import type { Action, ActionResult } from "@elizaos/core";
import { resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_ACCEPT_TASK = "SIC_ACCEPT_TASK";

export const sicAcceptTaskAction: Action = {
  name: SIC_ACCEPT_TASK,
  similes: ["ACCEPT_SIC_TASK", "APPROVE_ESCROW_WORK", "SETTLE_TASK"],
  description:
    "Accept a SIC escrow submission as the poster: pays the worker the escrowed amount minus the snapshotted fee and the fee to the treasury. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [taskIdParameter],
  validate: async (_runtime, message, _state, options) => resolveTaskId(message, options) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> =>
    runTaskIdTool(runtime, message, options, "sic_accept", "SIC accept"),
};
