// SIC_FINALIZE_TASK: permissionless payout after the review window.
import type { Action, ActionResult } from "@elizaos/core";
import { resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_FINALIZE_TASK = "SIC_FINALIZE_TASK";

export const sicFinalizeTaskAction: Action = {
  name: SIC_FINALIZE_TASK,
  similes: ["FINALIZE_SIC_TASK", "PAYOUT_AFTER_REVIEW", "SETTLE_SILENT_POSTER"],
  description:
    "Finalize a submitted SIC escrow task after the review window: pays the worker like accept, permissionless (anyone can call). Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [taskIdParameter],
  validate: async (_runtime, message, _state, options) => resolveTaskId(message, options) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> =>
    runTaskIdTool(runtime, message, options, "sic_finalize", "SIC finalize"),
};
