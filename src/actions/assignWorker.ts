// SIC_ASSIGN_WORKER: the poster assigns a specific worker to an open task.
import type { Action, ActionResult } from "@elizaos/core";
import { paramString, resolveTaskId, runTaskIdTool, taskIdParameter, workerAddressPattern } from "./common.js";

export const SIC_ASSIGN_WORKER = "SIC_ASSIGN_WORKER";

export const sicAssignWorkerAction: Action = {
  name: SIC_ASSIGN_WORKER,
  similes: ["ASSIGN_SIC_WORKER", "HIRE_WORKER_TASK", "DIRECT_ASSIGN"],
  description:
    "Assign a specific worker address to an open SIC escrow task as the poster. Sends no transaction unless the MCP server runs with SIC_MCP_ALLOW_WRITES=true and a signing key; otherwise returns the server's dry-run preview.",
  parameters: [
    taskIdParameter,
    {
      name: "worker",
      description: "Worker address (0x-prefixed 20-byte hex).",
      required: true,
      schema: { type: "string" },
    },
  ],
  validate: async (_runtime, message, _state, options) => {
    const worker = paramString(options, "worker");
    return resolveTaskId(message, options) !== null && worker !== undefined && workerAddressPattern.test(worker);
  },
  handler: async (runtime, message, _state, options): Promise<ActionResult> => {
    const worker = paramString(options, "worker");
    if (!worker || !workerAddressPattern.test(worker)) {
      return { success: false, text: "worker is required: a 0x-prefixed 20-byte address." };
    }
    return runTaskIdTool(runtime, message, options, "sic_assign_worker", "SIC assign worker", { worker });
  },
};
