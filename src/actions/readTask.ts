// Read-only SIC escrow action: resolves a task id and returns the task state
// through the SIC MCP service. Never writes, never moves funds.
import type { Action, ActionResult } from "@elizaos/core";
import { callSicTool, getCaller, resolveTaskId } from "./common.js";

export const SIC_READ_TASK = "SIC_READ_TASK";

export const sicReadTaskAction: Action = {
  name: SIC_READ_TASK,
  similes: ["READ_SIC_TASK", "SIC_TASK_STATUS", "CHECK_ESCROW_TASK"],
  description:
    "Read one SIC escrow task (amount, status, poster, worker, deadline) by id. Read-only: never spends USDC, never needs a private key.",
  parameters: [
    {
      name: "taskId",
      description: "Positive integer id of the SIC task to read.",
      required: true,
      schema: { type: "string" },
    },
  ],
  validate: async (_runtime, message, _state, options) => resolveTaskId(message, options) !== null,
  handler: async (runtime, message, _state, options): Promise<ActionResult> => {
    const taskId = resolveTaskId(message, options);
    if (!taskId) {
      return { success: false, text: "I need a task id (positive integer) to read a SIC task." };
    }
    try {
      const caller = getCaller(runtime);
      return await callSicTool(caller, "sic_read_task", { taskId }, "SIC read");
    } catch (error) {
      return { success: false, text: error instanceof Error ? error.message : String(error) };
    }
  },
};
