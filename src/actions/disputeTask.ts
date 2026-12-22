// SIC_DISPUTE_TASK: poster or worker opens a dispute during the review window.
import type { Action, ActionResult } from "@elizaos/core";
import { bytes32OrText, paramString, resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_DISPUTE_TASK = "SIC_DISPUTE_TASK";

export const sicDisputeTaskAction: Action = {
  name: SIC_DISPUTE_TASK,
  similes: ["DISPUTE_SIC_TASK", "OPEN_ESCROW_DISPUTE", "CONTEST_SUBMISSION"],
  description:
    "Open a dispute on a submitted SIC escrow task as the poster or worker. reason is UTF-8 text or a 0x-prefixed 32-byte hash. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [
    taskIdParameter,
    { name: "reason", description: "Dispute reason text, or a 0x bytes32 hash.", required: true, schema: { type: "string" } },
  ],
  validate: async (_runtime, message, _state, options) => {
    const reason = paramString(options, "reason");
    return resolveTaskId(options) !== null && reason !== undefined && bytes32OrText(reason) !== null;
  },
  handler: async (runtime, message, _state, options): Promise<ActionResult> => {
    const reason = paramString(options, "reason");
    if (!reason) return { success: false, text: "reason is required: dispute text or a 0x bytes32 hash." };
    if (bytes32OrText(reason) === null) return { success: false, text: "reason looks like a hash but is not a 0x-prefixed 32-byte value." };
    return runTaskIdTool(runtime, message, options, "sic_dispute", "SIC dispute", { reason });
  },
};
