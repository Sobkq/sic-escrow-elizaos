// Read-only SIC escrow action: reads chain/config state (fee, caps, pause,
// writesEnabled, signer) through the SIC MCP service. Never writes.
import type { Action, ActionResult } from "@elizaos/core";
import { callSicTool, getCaller } from "./common.js";

export const SIC_CONFIG = "SIC_CONFIG";

export const sicConfigAction: Action = {
  name: SIC_CONFIG,
  similes: ["SIC_ESCROW_CONFIG", "SHOW_ESCROW_SETTINGS", "MCP_CONFIG"],
  description:
    "Read SIC escrow configuration: chain, USDC, fee bps, per-task and TVL caps, pause flag, spend limit, whether writes are enabled and the signer. Read-only: never spends USDC, never reveals a key.",
  parameters: [],
  validate: async () => true,
  handler: async (runtime): Promise<ActionResult> => {
    try {
      const caller = getCaller(runtime);
      return await callSicTool(caller, "sic_config", {}, "SIC config");
    } catch (error) {
      return { success: false, text: error instanceof Error ? error.message : String(error) };
    }
  },
};
