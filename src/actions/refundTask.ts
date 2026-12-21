// SIC_REFUND_TASK: after the deadline, returns the escrow to the poster.
import type { Action, ActionResult } from "@elizaos/core";
import { resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_REFUND_TASK = "SIC_REFUND_TASK";

export const sicRefundTaskAction: Action = {
  name: SIC_REFUND_TASK,
  similes: ["REFUND_SIC_TASK", "RECLAIM_ESCROW", "CANCEL_EXPIRED_TASK"],
  description:
    "Refund a SIC escrow task after its deadline when it is still open/assigned and no result was submitted: the full escrow returns to the poster, no fee. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [taskIdParameter],
  validate: async (_runtime, message, _state, options) => resolveTaskId(message, options) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> =>
    runTaskIdTool(runtime, message, options, "sic_refund", "SIC refund"),
};
