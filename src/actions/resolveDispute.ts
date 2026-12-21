// SIC_RESOLVE_DISPUTE: the arbiter settles a disputed task by worker share.
import type { Action, ActionResult } from "@elizaos/core";
import { paramString, parseBps, resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_RESOLVE_DISPUTE = "SIC_RESOLVE_DISPUTE";

export const sicResolveDisputeAction: Action = {
  name: SIC_RESOLVE_DISPUTE,
  similes: ["RESOLVE_SIC_DISPUTE", "ARBITRATE_ESCROW_TASK", "SETTLE_DISPUTE"],
  description:
    "Resolve a disputed SIC escrow task as the arbiter: workerShareBps is the worker's gross share (0 = full poster refund, 10000 = full worker payment, fee applies to the worker share only). Use SIC_PREVIEW_RESOLVE first. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [
    taskIdParameter,
    {
      name: "workerShareBps",
      description: "Worker gross share in basis points, integer 0 to 10000.",
      required: true,
      schema: { type: "number" },
    },
  ],
  validate: async (_runtime, message, _state, options) =>
    resolveTaskId(message, options) !== null && parseBps(paramString(options, "workerShareBps")) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> => {
    const workerShareBps = parseBps(paramString(options, "workerShareBps"));
    if (workerShareBps === null) return { success: false, text: "workerShareBps is required: an integer from 0 to 10000." };
    return runTaskIdTool(runtime, message, options, "sic_resolve", "SIC resolve", { workerShareBps });
  },
};
