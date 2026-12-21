// Read-only SIC escrow action: lists every task through the SIC MCP service.
// Never writes, never moves funds, needs no key.
import type { Action, ActionResult } from "@elizaos/core";
import { callSicTool, getCaller } from "./common.js";

export const SIC_LIST_TASKS = "SIC_LIST_TASKS";

export const sicListTasksAction: Action = {
  name: SIC_LIST_TASKS,
  similes: ["LIST_SIC_TASKS", "SHOW_ESCROW_TASKS", "ALL_TASKS"],
  description:
    "List every SIC escrow task (id, status, amount, poster, worker, deadline). Read-only: never spends USDC, never needs a private key.",
  parameters: [],
  validate: async () => true,
  handler: async (runtime): Promise<ActionResult> => {
    try {
      const caller = getCaller(runtime);
      return await callSicTool(caller, "sic_list_tasks", {}, "SIC list");
    } catch (error) {
      return { success: false, text: error instanceof Error ? error.message : String(error) };
    }
  },
};
