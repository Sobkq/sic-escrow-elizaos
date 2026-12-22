// Read-only SIC escrow action: previews a dispute split for a worker share.
// Matches previewResolve on-chain; use before resolving a dispute.
import type { Action, ActionResult } from "@elizaos/core";
import { paramString, parseBps, resolveTaskId, runTaskIdTool, taskIdParameter } from "./common.js";

export const SIC_PREVIEW_RESOLVE = "SIC_PREVIEW_RESOLVE";

export const sicPreviewResolveAction: Action = {
  name: SIC_PREVIEW_RESOLVE,
  similes: ["PREVIEW_SIC_RESOLVE", "SIMULATE_DISPUTE_SPLIT", "CHECK_RESOLVE_SPLIT"],
  description:
    "Preview a SIC dispute split: the worker gross/net, protocol fee and poster refund for a given worker share in basis points (0 = full refund, 10000 = full worker payment). Read-only; use before SIC_RESOLVE_DISPUTE.",
  parameters: [
    taskIdParameter,
    {
      name: "workerShareBps",
      description: "Worker gross share in basis points, integer 0 to 10000 (5000 = 50%).",
      required: true,
      schema: { type: "number" },
    },
  ],
  validate: async (_runtime, message, _state, options) =>
    resolveTaskId(options) !== null && parseBps(paramString(options, "workerShareBps")) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> => {
    const workerShareBps = parseBps(paramString(options, "workerShareBps"));
    if (workerShareBps === null) return { success: false, text: "workerShareBps is required: an integer from 0 to 10000." };
    // The pinned server names the preview input workerBps (a string); the action
    // contract stays workerShareBps like SIC_RESOLVE_DISPUTE, so the agent sees one name.
    return runTaskIdTool(runtime, message, options, "sic_preview_resolve", "SIC preview resolve", { workerBps: String(workerShareBps) });
  },
};
