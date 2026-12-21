// SIC_CLAIM_TASK: claims an open SIC escrow task as the MCP signer.
import type { Action, ActionResult } from "@elizaos/core";
import { resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_CLAIM_TASK = "SIC_CLAIM_TASK";

export const sicClaimTaskAction: Action = {
  name: SIC_CLAIM_TASK,
  similes: ["CLAIM_SIC_TASK", "TAKE_ESCROW_TASK", "ACCEPT_OPEN_TASK"],
  description:
    "Claim an open SIC escrow task by id as the MCP signer (the poster cannot claim their own task). Moves no USDC. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [taskIdParameter],
  validate: async (_runtime, message, _state, options) => resolveTaskId(message, options) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> =>
    runTaskIdTool(runtime, message, options, "sic_claim", "SIC claim"),
};
